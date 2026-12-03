import { Prisma, type PrismaClient } from "@prisma/client";
import { inspectRepairTagAssignments, parseRepairIds, parseRepairTagReleaseRequest, type RepairTagReleasePreview } from "@/lib/repair-tag-release";
import { ShipmentTagReleaseError, shipmentTagReleaseFailure } from "@/lib/shipment-tag-release";

const conflict = "修理、発送、またはタグ割当の状態が変更されました。一覧を再読み込みして確認してください。";
const timeoutMessage = "一括納品の処理時間が上限に達しました。処理結果を一覧で確認し、必要なら再度プレビューしてください。";

export function bulkDeliveryFailure(error: unknown): { status: number; message: string } {
  if (error && typeof error === "object" && "code" in error && error.code === "P2028")
    return { status: 503, message: timeoutMessage };
  return shipmentTagReleaseFailure(error);
}
type Snapshot = ReturnType<typeof parseRepairTagReleaseRequest>["snapshot"];
const DELIVERABLE_STATUSES = ["作業完了", "キャンセル返却", "修理不可返却"] as const;
type StatusSnapshot = { repairId: number; status: string }[];
export type BulkDeliveryPreview = RepairTagReleasePreview & { deliverable: boolean; blockers: string[]; statusSnapshot: StatusSnapshot; unissuedRepairIds: number[] };

export function parseBulkDeliveryRequest(body: unknown): { repairIds: number[]; confirmed: true; releaseTags: boolean; snapshot: Snapshot; statusSnapshot: StatusSnapshot; acknowledgedUnissuedRepairIds: number[] } {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["repairIds", "confirmed", "releaseTags", "snapshot", "statusSnapshot", "acknowledgedUnissuedRepairIds"].includes(key))) {
    throw new ShipmentTagReleaseError(400, "入力が不正です。");
  }
  const value = body as Record<string, unknown>;
  if (typeof value.releaseTags !== "boolean") throw new ShipmentTagReleaseError(400, "タグ解放の選択が不正です。");
  const parsed = parseRepairTagReleaseRequest({ repairIds: value.repairIds, confirmed: value.confirmed, snapshot: value.snapshot });
  const acknowledged = value.acknowledgedUnissuedRepairIds;
  if (!Array.isArray(acknowledged) || acknowledged.some(id => !Number.isSafeInteger(id) || !parsed.repairIds.includes(id)) ||
      new Set(acknowledged).size !== acknowledged.length)
    throw new ShipmentTagReleaseError(400, "未発行の納品書に関する確認内容が不正です。再プレビューしてください。");
  if (!Array.isArray(value.statusSnapshot) || value.statusSnapshot.length !== parsed.repairIds.length)
    throw new ShipmentTagReleaseError(400, "全選択案件のステータス確認が必要です。");
  const statusSnapshot = value.statusSnapshot.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        Object.keys(item).length !== 2 || !Object.hasOwn(item, "repairId") || !Object.hasOwn(item, "status"))
      throw new ShipmentTagReleaseError(400, "ステータスの確認内容が不正です。");
    const row = item as Record<string, unknown>;
    if (!parsed.repairIds.includes(row.repairId as number) ||
        !DELIVERABLE_STATUSES.includes(row.status as typeof DELIVERABLE_STATUSES[number]))
      throw new ShipmentTagReleaseError(400, "ステータスの確認内容が不正です。");
    return { repairId: row.repairId as number, status: row.status as string };
  });
  if (new Set(statusSnapshot.map(row => row.repairId)).size !== parsed.repairIds.length)
    throw new ShipmentTagReleaseError(400, "ステータスの確認内容が不正です。");
  return { ...parsed, releaseTags: value.releaseTags, statusSnapshot, acknowledgedUnissuedRepairIds: acknowledged };
}

async function inspect(tx: Prisma.TransactionClient, repairIds: number[]): Promise<{
  preview: BulkDeliveryPreview; missingDates: Map<number, Date | null>;
}> {
  const repairs = await tx.repair.findMany({ where: { id: { in: repairIds } }, select: {
    id: true, status: true, deliveryDateActual: true, deliveryNoteId: true,
    shipmentRepairs: { select: { shipment: { select: { direction: true, status: true, deliveredAt: true } } } },
  } });
  if (repairs.length !== repairIds.length) throw new ShipmentTagReleaseError(404, "選択した修理案件が見つかりません。");
  const blockers: string[] = [];
  if (repairs.some(repair => !DELIVERABLE_STATUSES.includes(repair.status as typeof DELIVERABLE_STATUSES[number])))
    blockers.push("納品・返却可能な状態（作業完了・キャンセル返却・修理不可返却）以外の案件が含まれています。");
  if (repairs.some(repair => repair.shipmentRepairs.some(link =>
    link.shipment.direction === "OUTBOUND" && link.shipment.status !== "CANCELLED" && link.shipment.status !== "DELIVERED"))) {
    blockers.push("進行中の発送に含まれる案件があります。");
  }
  const missingDates = new Map<number, Date | null>();
  for (const repair of repairs) {
    const deliveredShipments = repair.shipmentRepairs.map(link => link.shipment).filter(shipment =>
      shipment.direction === "OUTBOUND" && shipment.status === "DELIVERED");
    if (deliveredShipments.some(shipment => !shipment.deliveredAt)) {
      blockers.push(`${repair.id}: 配達完了した発送の日時がありません。`);
    }
    if (!repair.deliveryDateActual) {
      const dates = deliveredShipments.flatMap(shipment => shipment.deliveredAt ? [shipment.deliveredAt] : []);
      missingDates.set(repair.id, dates.length ? new Date(Math.max(...dates.map(date => date.getTime()))) : null);
    }
  }
  const tags = await inspectRepairTagAssignments(tx, repairIds);
  const statuses = new Map(repairs.map(repair => [repair.id, repair.status]));
  const unissuedIds = new Set(repairs.filter(repair => repair.deliveryNoteId === null).map(repair => repair.id));
  return { preview: { ...tags, deliverable: blockers.length === 0, blockers,
    statusSnapshot: repairIds.map(repairId => ({ repairId, status: statuses.get(repairId)! })),
    unissuedRepairIds: repairIds.filter(repairId => unissuedIds.has(repairId)) }, missingDates };
}

export async function previewBulkDelivery(db: PrismaClient, repairIds: number[]): Promise<BulkDeliveryPreview> {
  return db.$transaction(async tx => (await inspect(tx, repairIds)).preview,
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function deliverSelectedRepairs(db: PrismaClient, input: ReturnType<typeof parseBulkDeliveryRequest>, adminId: number) {
  if (input.confirmed !== true) throw new ShipmentTagReleaseError(400, "明示的な確認が必要です。");
  return db.$transaction(async tx => {
    // Match the row locking order used by shipment delivery completion.
    const sortedIds = [...input.repairIds].sort((a, b) => a - b);
    await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" IN (${Prisma.join(sortedIds)}) ORDER BY "id" FOR UPDATE`;
    const { preview: current, missingDates } = await inspect(tx, input.repairIds);
    if (current.unissuedRepairIds.length !== input.acknowledgedUnissuedRepairIds.length ||
        current.unissuedRepairIds.some(id => !input.acknowledgedUnissuedRepairIds.includes(id)))
      throw new ShipmentTagReleaseError(409, "納品書の発行状況が変更されました。再プレビューして確認してください。");
    if (!current.deliverable) throw new ShipmentTagReleaseError(409, current.blockers.join(" "));
    const expectedStatuses = new Map(input.statusSnapshot.map(row => [row.repairId, row.status]));
    if (current.statusSnapshot.some(row => expectedStatuses.get(row.repairId) !== row.status))
      throw new ShipmentTagReleaseError(409, conflict);
    if (input.releaseTags) {
      if (current.rows.some(row => row.status === "INVALID_ASSIGNMENT")) throw new ShipmentTagReleaseError(409, "無効なNFCタグ割当があります。");
      const expected = new Map(input.snapshot.map(row => [row.repairId, row]));
      if (current.rows.some(row => {
        const previous = expected.get(row.repairId);
        return !previous || previous.assignmentId !== row.assignmentId || previous.physicalTagId !== row.physicalTagId;
      })) throw new ShipmentTagReleaseError(409, conflict);
    }

    // The canonical Japan Post completion path finalizes these same terminal statuses
    // with only a Repair status/date update and a status log; no part reconciliation.
    const deliveredAt = new Date();
    const groups = new Map<string, { ids: number[]; date: Date | null }>();
    for (const repairId of input.repairIds) {
      const date = missingDates.has(repairId) ? missingDates.get(repairId) ?? deliveredAt : null;
      const key = date?.toISOString() ?? "existing";
      const group = groups.get(key) ?? { ids: [], date };
      group.ids.push(repairId);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const updated = await tx.repair.updateMany({
        where: { id: { in: group.ids }, status: { in: [...DELIVERABLE_STATUSES] } },
        data: { status: "納品済み", ...(group.date ? { deliveryDateActual: group.date } : {}) },
      });
      if (updated.count !== group.ids.length) throw new ShipmentTagReleaseError(409, conflict);
    }
    const logged = await tx.repairStatusLog.createMany({ data: input.repairIds.map(repairId => ({
      repairId, status: "納品済み", changedBy: adminId,
    })) });
    if (logged.count !== input.repairIds.length) throw new ShipmentTagReleaseError(409, conflict);
    if (input.releaseTags) {
      const ready = current.rows.filter(row => row.status === "READY");
      if (ready.length) {
        const released = await tx.physicalTagAssignment.updateMany({ where: {
          OR: ready.map(row => ({ id: row.assignmentId!, repairId: row.repairId, physicalTagId: row.physicalTagId! })),
          releasedAt: null, physicalTag: { status: "ACTIVE" },
        }, data: { releasedAt: deliveredAt, releasedBy: adminId, releaseReason: "一括納品時にNFCタグ割当解除" } });
        if (released.count !== ready.length) throw new ShipmentTagReleaseError(409, conflict);
      }
    }
    return { deliveredCount: input.repairIds.length, releasedCount: input.releaseTags ? current.eligibleCount : 0,
      skippedCount: input.releaseTags ? current.skippedCount : 0 };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 30000 });
}

export { parseRepairIds };
