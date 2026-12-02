import { Prisma, type PrismaClient } from "@prisma/client";
import { persistManualRepairStatus } from "@/lib/repair-manual-status";
import { inspectRepairTagAssignments, parseRepairIds, parseRepairTagReleaseRequest, type RepairTagReleasePreview } from "@/lib/repair-tag-release";
import { ShipmentTagReleaseError } from "@/lib/shipment-tag-release";

const conflict = "修理、発送、またはタグ割当の状態が変更されました。一覧を再読み込みして確認してください。";
type Snapshot = ReturnType<typeof parseRepairTagReleaseRequest>["snapshot"];
const DELIVERABLE_STATUSES = ["作業完了", "キャンセル返却", "修理不可返却"] as const;
type StatusSnapshot = { repairId: number; status: string }[];
export type BulkDeliveryPreview = RepairTagReleasePreview & { deliverable: boolean; blockers: string[]; statusSnapshot: StatusSnapshot };

export function parseBulkDeliveryRequest(body: unknown): { repairIds: number[]; confirmed: true; releaseTags: boolean; snapshot: Snapshot; statusSnapshot: StatusSnapshot } {
  if (!body || typeof body !== "object" || Array.isArray(body) ||
      Object.keys(body).some(key => !["repairIds", "confirmed", "releaseTags", "snapshot", "statusSnapshot"].includes(key))) {
    throw new ShipmentTagReleaseError(400, "入力が不正です。");
  }
  const value = body as Record<string, unknown>;
  if (typeof value.releaseTags !== "boolean") throw new ShipmentTagReleaseError(400, "タグ解放の選択が不正です。");
  const parsed = parseRepairTagReleaseRequest({ repairIds: value.repairIds, confirmed: value.confirmed, snapshot: value.snapshot });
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
  return { ...parsed, releaseTags: value.releaseTags, statusSnapshot };
}

async function inspect(tx: Prisma.TransactionClient, repairIds: number[]): Promise<{
  preview: BulkDeliveryPreview; missingDates: Map<number, Date | null>;
}> {
  const repairs = await tx.repair.findMany({ where: { id: { in: repairIds } }, select: {
    id: true, status: true, deliveryDateActual: true,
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
  return { preview: { ...tags, deliverable: blockers.length === 0, blockers,
    statusSnapshot: repairIds.map(repairId => ({ repairId, status: statuses.get(repairId)! })) }, missingDates };
}

export async function previewBulkDelivery(db: PrismaClient, repairIds: number[]): Promise<BulkDeliveryPreview> {
  return db.$transaction(async tx => (await inspect(tx, repairIds)).preview,
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

export async function deliverSelectedRepairs(db: PrismaClient, input: ReturnType<typeof parseBulkDeliveryRequest>, adminId: number,
  persist: typeof persistManualRepairStatus = persistManualRepairStatus) {
  if (input.confirmed !== true) throw new ShipmentTagReleaseError(400, "明示的な確認が必要です。");
  return db.$transaction(async tx => {
    // Match the row locking order used by shipment delivery completion.
    for (const repairId of [...input.repairIds].sort((a, b) => a - b)) {
      await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" = ${repairId} FOR UPDATE`;
    }
    const { preview: current, missingDates } = await inspect(tx, input.repairIds);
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

    const deliveredAt = new Date();
    for (const repairId of input.repairIds) {
      const result = await persist(tx, repairId, "納品済み", adminId);
      if (result.repair.status !== "納品済み") throw new ShipmentTagReleaseError(409, conflict);
      if (missingDates.has(repairId)) {
        await tx.repair.update({ where: { id: repairId }, data: { deliveryDateActual: missingDates.get(repairId) ?? deliveredAt } });
      }
    }
    if (input.releaseTags) {
      for (const row of current.rows.filter(row => row.status === "READY")) {
        const released = await tx.physicalTagAssignment.updateMany({ where: {
          id: row.assignmentId!, repairId: row.repairId, physicalTagId: row.physicalTagId!, releasedAt: null,
          physicalTag: { status: "ACTIVE" },
        }, data: { releasedAt: deliveredAt, releasedBy: adminId, releaseReason: "一括納品時にNFCタグ割当解除" } });
        if (released.count !== 1) throw new ShipmentTagReleaseError(409, conflict);
      }
    }
    return { deliveredCount: input.repairIds.length, releasedCount: input.releaseTags ? current.eligibleCount : 0,
      skippedCount: input.releaseTags ? current.skippedCount : 0 };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 5000, timeout: 20000 });
}

export { parseRepairIds };
