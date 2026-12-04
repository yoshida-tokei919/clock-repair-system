import { Prisma } from "@prisma/client";
import { isIncomingPartOrder, resolveRepairPartsReadiness } from "./repair-parts-readiness";
import { loadRepairOrderCoverage, syncRepairStatusForOrderCoverage } from "./repair-parts-status";

export const ORDER_EXCLUSION_HISTORY = ["excluded", "exclusion_restored", "exclusion_resolved"];

export class OrderExclusionError extends Error {
  constructor(message: string, public status = 409) { super(message); }
}

export type OrderSelection = { id: number; updatedAt: string };
export type OrderExclusionAction = "exclude" | "restore";

export function parseOrderExclusion(value: unknown): { action: OrderExclusionAction; orders: OrderSelection[] } {
  const input = value as { action?: unknown; orders?: unknown } | null;
  if ((input?.action !== "exclude" && input?.action !== "restore") ||
      !Array.isArray(input.orders) || input.orders.length === 0 ||
      (input.action === "restore" && input.orders.length !== 1)) {
    throw new OrderExclusionError("対象の発注を選択してください。", 400);
  }
  const ids = new Set<number>();
  for (const row of input.orders) {
    if (!row || !Number.isInteger(row.id) || row.id < 1 || row.id > 2147483647 || ids.has(row.id) ||
        typeof row.updatedAt !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.updatedAt) ||
        !Number.isFinite(Date.parse(row.updatedAt)) || new Date(row.updatedAt).toISOString() !== row.updatedAt) {
      throw new OrderExclusionError("発注IDまたは更新日時が正しくありません。", 400);
    }
    ids.add(row.id);
  }
  return { action: input.action, orders: input.orders };
}

// Repair save, approval and reopen already take this row lock. Acquire it before
// touching order rows, in repair ID order for requests spanning several repairs.
export async function lockOrderRepairs(tx: Prisma.TransactionClient, repairIds: readonly number[]) {
  if (!repairIds.length) return;
  await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" IN (${Prisma.join(repairIds)}) ORDER BY "id" FOR UPDATE`;
}

export async function lockOrderRows(tx: Prisma.TransactionClient, ids: readonly number[]) {
  await tx.$queryRaw`SELECT "id" FROM "OrderRequest" WHERE "id" IN (${Prisma.join(ids)}) ORDER BY "id" FOR UPDATE`;
}

export function isClosedForOrderExclusion(status: string) {
  return isCancelledForOrderExclusion(status) || status === "作業完了" || status === "納品済み";
}

export function isCancelledForOrderExclusion(status: string) {
  return ["キャンセル", "キャンセル返却", "修理不可返却"].includes(status);
}

type QuantityRow = { id: number; quantity: number };
export const sumOrderQuantities = (rows: readonly { quantity: number }[]) =>
  rows.reduce((sum, row) => sum + Math.max(0, row.quantity), 0);

export function getLegacyAssignedCoverage(allocated: number, assigned: number) {
  // Old assignment did not decrement physical stock. Account for its order
  // history without counting the same units as both allocated and free stock.
  return Math.max(0, assigned - allocated);
}

// Keep only the waived units still within saved demand after physical reservations
// and incoming orders. Free stock does not retire a waiver.
export async function retainExcludedQuantity(tx: Prisma.TransactionClient, rows: QuantityRow[], shortage: number) {
  let remaining = shortage;
  for (const row of rows.sort((a, b) => a.id - b.id)) {
    if (remaining === 0 || row.quantity <= 0) {
      await tx.orderRequest.update({ where: { id: row.id }, data: { status: "exclusion_resolved" } });
      continue;
    }
    const quantity = Math.min(row.quantity, remaining);
    if (row.quantity !== quantity) {
      await tx.orderRequest.update({ where: { id: row.id }, data: { quantity } });
    }
    remaining -= quantity;
  }
  return shortage - remaining;
}

const repairStatusSelect = { status: true, approvalStatus: true, partsAllocationLegacy: true } as const;

export async function loadOrderDemand(tx: Prisma.TransactionClient, repairId: number, partsMasterId: number) {
  const [repair, items, allocation, master, orders] = await Promise.all([
    tx.repair.findUnique({ where: { id: repairId }, select: repairStatusSelect }),
    tx.estimateItem.findMany({
      where: { estimate: { repairId }, type: "part", partsMasterId },
      select: { quantity: true },
    }),
    tx.repairPartAllocation.findUnique({
      where: { repairId_partsMasterId: { repairId, partsMasterId } },
      select: { state: true, quantity: true },
    }),
    tx.partsMaster.findUnique({ where: { id: partsMasterId }, select: { stockQuantity: true } }),
    tx.orderRequest.findMany({
      where: { repairId, partsMasterId, status: { in: ["pending", "ordered", "received", "excluded", "assigned"] } },
      select: { id: true, status: true, quantity: true },
    }),
  ]);
  const required = sumOrderQuantities(items.map(item => ({ quantity: item.quantity ?? 1 })));
  const allocated = allocation?.state === "RESERVED" || allocation?.state === "CONSUMED" ? allocation.quantity : 0;
  const incoming = sumOrderQuantities(orders.filter(order => isIncomingPartOrder(order.status)));
  const received = sumOrderQuantities(orders.filter(order => order.status === "received"));
  const legacyCoverage = repair?.partsAllocationLegacy
    ? getLegacyAssignedCoverage(allocated, sumOrderQuantities(orders.filter(order => order.status === "assigned"))) : 0;
  const durableShortage = repair && !isClosedForOrderExclusion(repair.status)
    ? Math.max(0, required - allocated - incoming - legacyCoverage) : 0;
  return {
    repair,
    requiredQuantity: required,
    allocatedQuantity: allocated,
    stockQuantity: master?.stockQuantity ?? null,
    durableShortage,
    shortageAfterStock: Math.max(0, durableShortage - Math.max(0, (master?.stockQuantity ?? 0) - legacyCoverage - received)),
    pending: orders.filter(order => order.status === "pending"),
    excluded: orders.filter(order => order.status === "excluded"),
  };
}

const selectionConflict = () => new OrderExclusionError("選択した発注の状態が変わりました。画面を更新して確認してください。");

const RESTORABLE_REPAIR_STATUSES = new Set([
  "送付待ち", "受付", "見積中", "承認待ち", "部品待ち(未注文)", "部品待ち(注文済み)", "部品入荷済み", "作業待ち", "保留",
]);

async function releasePlanForRestore(tx: Prisma.TransactionClient, repairId: number, orderId: number,
  partsAllocationLegacy: boolean) {
  const coverage = await loadRepairOrderCoverage(tx, repairId);
  const input = { repairId, partsAllocationLegacy, ...coverage };
  if (resolveRepairPartsReadiness(input).isReady !== true) return;
  const orders = coverage.orders.map(order => order.id === orderId ? { ...order, status: "pending" } : order);
  if (resolveRepairPartsReadiness({ ...input, orders }).isReady === true) return;

  const { scheduledDate, scheduleLocked, scheduleSegments } = await tx.repair.findUniqueOrThrow({
    where: { id: repairId },
    select: {
      scheduledDate: true, scheduleLocked: true,
      scheduleSegments: { orderBy: { workDate: "asc" }, select: { source: true, workDate: true } },
    },
  });
  if (scheduleLocked && (scheduledDate || scheduleSegments.length > 0)) {
    throw new OrderExclusionError("作業予定の固定を解除し、必要に応じて予定を調整してから発注を復元してください。");
  }
  // The schedule editor only changes the date without segments. In a split AUTO
  // plan the first work date is the scheduler's summary. Standalone dates have no source.
  if (scheduleSegments.some(segment => segment.source !== "AUTO") ||
      (scheduledDate && scheduledDate.getTime() !== scheduleSegments[0]?.workDate.getTime())) {
    throw new OrderExclusionError("作業予定を解除または調整してから発注を復元してください。");
  }
  // Write the locked row even for a segment-only or empty plan. A racing v2
  // apply uses Serializable and must write this row or reference it via the
  // segment FK, including when its summary date would stay the same.
  await tx.repair.update({
    where: { id: repairId }, data: scheduledDate ? { scheduledDate: null } : { updatedAt: new Date() },
  });
  if (scheduleSegments.length > 0) {
    await tx.repairScheduleSegment.deleteMany({ where: { repairId, source: "AUTO" } });
  }
}

/** Caller owns the transaction. Read under the repair lock, including newly committed work sessions. */
export async function changeOrderExclusion(tx: Prisma.TransactionClient,
  { action, orders }: ReturnType<typeof parseOrderExclusion>,
) {
  const ids = orders.map(order => order.id);
  const linked = await tx.orderRequest.findMany({ where: { id: { in: ids } }, select: { id: true, repairId: true } });
  const repairByOrder = new Map(linked.map(row => [row.id, row.repairId]));
  const repairIds = [...new Set(linked.flatMap(row => row.repairId === null ? [] : [row.repairId]))];
  await lockOrderRepairs(tx, repairIds);
  await lockOrderRows(tx, ids);
  const rows = await tx.orderRequest.findMany({ where: { id: { in: ids } } });
  const versions = new Map(orders.map(order => [order.id, order.updatedAt]));
  const status = action === "exclude" ? "pending" : "excluded";
  if (rows.length !== ids.length || rows.some(row => row.status !== status || row.quantity <= 0 ||
      row.orderedAt !== null || row.receivedAt !== null ||
      row.updatedAt.toISOString() !== versions.get(row.id) ||
      repairByOrder.get(row.id) !== row.repairId)) {
    throw selectionConflict();
  }

  const parts = new Map<string, typeof rows>();
  for (const row of rows.sort((a, b) => a.id - b.id)) {
    if (row.repairId === null) continue;
    if (row.partsMasterId === null) {
      if (action === "restore") throw new OrderExclusionError("案件に紐づく部品を確認できません。");
      continue;
    }
    const key = `${row.repairId}:${row.partsMasterId}`;
    parts.set(key, [...(parts.get(key) ?? []), row]);
  }
  const masterIds = [...new Set(rows.flatMap(row => row.partsMasterId === null ? [] : [row.partsMasterId]))];
  if (parts.size) {
    await tx.$queryRaw`SELECT "id" FROM "PartsMaster" WHERE "id" IN (${Prisma.join(masterIds)}) ORDER BY "id" FOR SHARE`;
  }
  const activeQuantities = new Map<number, number>();
  const repairs = new Map<number, NonNullable<Awaited<ReturnType<typeof loadOrderDemand>>["repair"]>>();
  let restoreInto: QuantityRow | undefined;
  for (const group of parts.values()) {
    const repairId = group[0].repairId!;
    const demand = await loadOrderDemand(tx, repairId, group[0].partsMasterId!);
    if (demand.repair) repairs.set(repairId, demand.repair);
    const excludedQuantity = sumOrderQuantities(demand.excluded);
    if (action === "exclude") {
      // Give the lowest order IDs first claim on the uncovered saved shortage.
      let remaining = Math.max(0, demand.durableShortage - excludedQuantity);
      for (const row of group) {
        const quantity = Math.min(row.quantity, remaining);
        activeQuantities.set(row.id, quantity);
        remaining -= quantity;
      }
    } else {
      const repair = await tx.repair.findUnique({
        where: { id: repairId },
        select: {
          workTimeSessions: { where: { activityType: "REPAIR" }, take: 1, select: { id: true } },
          logs: { where: { status: { in: ["作業中", "作業完了", "納品済み"] } }, take: 1, select: { id: true } },
        },
      });
      if (!demand.repair || !RESTORABLE_REPAIR_STATUSES.has(demand.repair.status) ||
          !repair || repair.workTimeSessions.length > 0 || repair.logs.length > 0) {
        throw new OrderExclusionError("復元できるのは、作業開始前の案件のみです。");
      }
      if (excludedQuantity + sumOrderQuantities(demand.pending) > demand.durableShortage ||
          demand.pending.length > 1) {
        throw new OrderExclusionError("現在の明細・引当・発注状況では復元できません。");
      }
      restoreInto = demand.pending[0];
      await releasePlanForRestore(tx, repairId, group[0].id, demand.repair.partsAllocationLegacy);
    }
  }

  if (action === "exclude") {
    const excludedIds: number[] = [];
    const resolvedIds: number[] = [];
    for (const row of rows) {
      const quantity = row.repairId === null ? row.quantity : activeQuantities.get(row.id) ?? 0;
      if (quantity === 0) {
        resolvedIds.push(row.id);
      } else if (quantity === row.quantity) {
        excludedIds.push(row.id);
      } else {
        // Keep the original row for the restorable units and record the surplus in history.
        const { id, updatedAt, ...history } = row;
        await tx.orderRequest.update({ where: { id }, data: { status: "excluded", quantity } });
        await tx.orderRequest.create({
          data: { ...history, status: "exclusion_resolved", quantity: history.quantity - quantity },
        });
      }
    }
    if (excludedIds.length) {
      await tx.orderRequest.updateMany({ where: { id: { in: excludedIds } }, data: { status: "excluded" } });
    }
    if (resolvedIds.length) {
      await tx.orderRequest.updateMany({ where: { id: { in: resolvedIds } }, data: { status: "exclusion_resolved" } });
    }
    for (const repairId of repairIds) {
      const repair = repairs.get(repairId) ??
        await tx.repair.findUnique({ where: { id: repairId }, select: repairStatusSelect });
      if (repair) await syncRepairStatusForOrderCoverage(tx, repairId, repair);
    }
    return;
  }

  const source = rows[0];
  if (restoreInto) {
    await tx.orderRequest.update({
      where: { id: restoreInto.id }, data: { quantity: { increment: source.quantity } },
    });
  } else {
    const { id, createdAt, updatedAt, orderedAt, receivedAt, expectedArrivalDate, ...details } = source;
    await tx.orderRequest.create({ data: { ...details, status: "pending" } });
  }
  await tx.orderRequest.update({ where: { id: source.id }, data: { status: "exclusion_restored" } });
  for (const [repairId, repair] of repairs) await syncRepairStatusForOrderCoverage(tx, repairId, repair);
}
