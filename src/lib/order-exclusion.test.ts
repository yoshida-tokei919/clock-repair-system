import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { Prisma } from "@prisma/client";
import { assertOrderTransition } from "./order-expected-arrival";
import { changeOrderExclusion, OrderExclusionError, parseOrderExclusion } from "./order-exclusion";
import { assertReceivedOrderCanBeAssigned, reconcileRepairPartAllocations, syncExistingPendingRepairOrders } from "./repair-part-allocation";
import { resolveRepairPartsReadiness } from "./repair-parts-readiness";
import { workReadiness } from "./simple-auto-scheduler";

const version = new Date("2026-12-03T00:00:00.000Z");
function order(id: number, partsMasterId: number | null, quantity: number, status = "pending", repairId: number | null = 7) {
  return { id, partsMasterId, quantity, status, repairId, partNameJp: `部品${partsMasterId}`,
    updatedAt: version, createdAt: version, orderedAt: null, receivedAt: null, expectedArrivalDate: null as Date | null };
}
const select = (...ids: number[]) => ids.map(id => ({ id, updatedAt: version.toISOString() }));
type Allocation = { partsMasterId: number; quantity: number; state: string };

function fixture(orders = [order(1, 11, 2), order(2, 22, 1)], legacy = false) {
  const stock = new Map([[11, 0], [22, 0]]);
  const repair = { status: "承認待ち", approvalStatus: "pending", partsAllocationLegacy: legacy,
    scheduledDate: null as Date | null, scheduleLocked: false,
    customer: { type: "individual" }, workTimeSessions: [] as { id: number }[], logs: [] as { id: number }[] };
  const scheduleSegments: { repairId: number; source: "AUTO" | "MANUAL"; workDate: Date }[] = [];
  const estimateItems = [11, 22].map((partsMasterId, index) => ({
    partsMasterId: partsMasterId as number | null, quantity: 2 - index, type: "part", unitPrice: 100,
  }));
  const allocations = new Map<number, Allocation>();
  const writes: string[] = [];
  const locks: string[] = [];
  const statusLogs: string[] = [];
  const tx = {
    $queryRaw: async (strings: TemplateStringsArray) => { locks.push(strings.join("")); },
    repair: {
      findUnique: async () => ({ ...repair }),
      findUniqueOrThrow: async () => ({ ...repair,
        scheduleSegments: scheduleSegments.filter(segment => segment.repairId === 7)
          .sort((a, b) => a.workDate.getTime() - b.workDate.getTime()),
      }),
      update: async ({ data }: { data: { status: string } }) => Object.assign(repair, data),
    },
    repairScheduleSegment: {
      deleteMany: async ({ where }: { where: { repairId: number; source: string } }) => {
        writes.push("delete segments");
        for (let i = scheduleSegments.length - 1; i >= 0; i--) {
          const segment = scheduleSegments[i];
          if (segment.repairId === where.repairId && segment.source === where.source) scheduleSegments.splice(i, 1);
        }
      },
    },
    estimateItem: {
      findMany: async ({ where }: { where: { partsMasterId: unknown } }) =>
        estimateItems.filter(item => typeof where.partsMasterId !== "number" || item.partsMasterId === where.partsMasterId),
    },
    repairPartAllocation: {
      findMany: async () => [...allocations.values()],
      findUnique: async ({ where }: { where: { repairId_partsMasterId: { partsMasterId: number } } }) =>
        allocations.get(where.repairId_partsMasterId.partsMasterId),
      upsert: async ({ create }: { create: Allocation }) => {
        writes.push("allocation");
        allocations.set(create.partsMasterId, create);
      },
      update: async ({ where, data }: { where: { repairId_partsMasterId: { partsMasterId: number } }; data: Partial<Allocation> }) =>
        Object.assign(allocations.get(where.repairId_partsMasterId.partsMasterId)!, data),
    },
    partsMaster: {
      findUnique: async ({ where }: { where: { id: number } }) => ({
        stockQuantity: stock.get(where.id), nameJp: `部品${where.id}`, nameEn: null, partRefs: null,
        cousinsNumber: null, supplierId: null,
      }),
      updateMany: async ({ where, data }: { where: { id: number }; data: { stockQuantity: { decrement: number } } }) => {
        writes.push("stock");
        stock.set(where.id, stock.get(where.id)! - data.stockQuantity.decrement);
        return { count: 1 };
      },
    },
    orderRequest: {
      findMany: async ({ where }: { where: { id?: { in: number[] }; repairId?: number; partsMasterId?: number;
        status?: string | { in: string[] } } }) => orders.filter(row =>
        (!where.id || where.id.in.includes(row.id)) &&
        (where.repairId === undefined || row.repairId === where.repairId) &&
        (where.partsMasterId === undefined || row.partsMasterId === where.partsMasterId) &&
        (!where.status || (typeof where.status === "string" ? row.status === where.status : where.status.in.includes(row.status)))),
      updateMany: async ({ where, data }: { where: { id: { in: number[] } }; data: { status: string } }) => {
        writes.push("orders");
        for (const row of orders.filter(row => where.id.in.includes(row.id))) Object.assign(row, data);
        return { count: where.id.in.length };
      },
      update: async ({ where, data }: { where: { id: number }; data: { status?: string; quantity?: number | { increment: number } } }) => {
        writes.push("order");
        const row = orders.find(row => row.id === where.id)!;
        if (data.status) row.status = data.status;
        if (typeof data.quantity === "number") row.quantity = data.quantity;
        if (typeof data.quantity === "object") row.quantity += data.quantity.increment;
        return row;
      },
      create: async ({ data }: { data: ReturnType<typeof order> }) => {
        writes.push("create");
        const row = { ...order(100 + orders.length, data.partsMasterId, data.quantity, data.status, data.repairId), ...data };
        orders.push(row);
        return row;
      },
    },
    repairStatusLog: {
      findFirst: async () => statusLogs.length ? { status: statusLogs.at(-1) } : null,
      create: async ({ data }: { data: { status: string } }) => statusLogs.push(data.status),
    },
  } as unknown as Prisma.TransactionClient;
  const readiness = () => resolveRepairPartsReadiness({
    repairId: 7, partsAllocationLegacy: legacy, estimateItems,
    allocations: [...allocations.values()], orders,
  });
  return { tx, orders, stock, repair, estimateItems, allocations, writes, locks, statusLogs, readiness, scheduleSegments };
}

test("validates strict ids, versions, duplicates and a single restore", () => {
  for (const orders of [[], select(1, 1), select(0), select(-1), select(1.5), select(2147483648),
    [{ id: "1", updatedAt: version.toISOString() }], [{ id: 1, updatedAt: "2026-02-30T00:00:00.000Z" }]]) {
    assert.throws(() => parseOrderExclusion({ action: "exclude", orders }), { status: 400 });
  }
  assert.throws(() => parseOrderExclusion({ action: "restore", orders: select(1, 2) }), { status: 400 });
  assert.deepEqual(parseOrderExclusion({ action: "exclude", orders: select(1, 2) }).orders, select(1, 2));
});

test("stale or ineligible rows reject the entire batch before splitting or updating any order", async () => {
  for (const status of ["ordered", "received", "assigned", "cancelled", "excluded", "missing", "stale"]) {
    const f = fixture([order(1, 11, 99), order(2, 22, 1)]);
    if (status === "missing") f.orders.pop();
    else if (status === "stale") f.orders[1].updatedAt = new Date();
    else f.orders[1].status = status;
    await assert.rejects(changeOrderExclusion(f.tx, { action: "exclude", orders: select(1, 2) }), OrderExclusionError);
    assert.deepEqual(f.writes, [], status);
    assert.equal(f.orders[0].status, "pending");
  }
});

test("a closed repair's pending order moves to nonrestorable history even with saved requirements", async () => {
  const f = fixture([order(1, 11, 2)]);
  f.repair.status = "キャンセル返却";
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
  assert.deepEqual(f.orders.map(row => [row.status, row.quantity]), [["exclusion_resolved", 2]]);
  await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(1) }), { status: 409 });
  assert.deepEqual(f.writes, ["orders"]);
});

test("mixed exclusion caps the saved shortage by ID and preserves surplus as nonrestorable history", async () => {
  const f = fixture([
    order(4, 11, 1), order(3, 11, 3), order(2, 22, 7), order(1, 11, 2),
    order(5, null, 1), order(6, null, 1, "pending", null), order(7, 11, 1, "excluded"),
  ]);
  f.estimateItems[0].quantity = 4;
  f.estimateItems[1].quantity = 0;
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(6, 5, 4, 3, 2, 1) });
  const surplus = f.orders.at(-1)!;
  assert.deepEqual(f.orders.map(row => [row.id, row.status, row.quantity]), [
    [4, "exclusion_resolved", 1], [3, "excluded", 1], [2, "exclusion_resolved", 7], [1, "excluded", 2],
    [5, "exclusion_resolved", 1], [6, "excluded", 1], [7, "excluded", 1], [surplus.id, "exclusion_resolved", 2],
  ]);
  assert.equal(surplus.partsMasterId, 11);
  assert.equal(surplus.repairId, 7);
  assert.equal(surplus.partNameJp, f.orders[1].partNameJp);
  assert.equal(f.allocations.size, 0);
  assert.deepEqual([...f.stock.values()], [0, 0]);

  f.estimateItems[0].quantity = 7;
  f.estimateItems[1].quantity = 2;
  await syncExistingPendingRepairOrders(f.tx, 7);
  const pending = () => f.orders.filter(row => row.status === "pending").map(row => [row.partsMasterId, row.quantity]).sort();
  assert.deepEqual(pending(), [[11, 3], [22, 2]]);
  for (const id of [2, 4, 5, surplus.id]) {
    await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(id) }), { status: 409 });
  }
  assert.deepEqual(pending(), [[11, 3], [22, 2]]);
  await changeOrderExclusion(f.tx, { action: "restore", orders: select(3) });
  assert.deepEqual(pending(), [[11, 4], [22, 2]]);
  assert.equal(surplus.status, "exclusion_resolved");
});

test("bulk exclusion and restore only change order rows, keeping history", async () => {
  const f = fixture([order(1, 11, 2), order(2, 22, 1), order(3, 22, 5, "received"), order(4, 11, 1, "cancelled")]);
  const estimate = structuredClone(f.estimateItems);
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1, 2) });
  assert.deepEqual(f.orders.map(row => row.status), ["excluded", "exclusion_resolved", "received", "cancelled"]);
  assert.deepEqual(f.writes, ["orders", "orders"]);
  assert.match(f.locks[0], /"Repair".*ORDER BY .*FOR UPDATE/);
  assert.match(f.locks[1], /"OrderRequest".*FOR UPDATE/);
  await changeOrderExclusion(f.tx, { action: "restore", orders: select(1) });
  assert.equal(f.orders[0].status, "exclusion_restored");
  assert.deepEqual(f.orders.filter(row => row.status === "pending").map(row => row.quantity), [2]);
  await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(1) }), OrderExclusionError);
  assert.deepEqual([...f.stock.values()], [0, 0]);
  assert.deepEqual(f.estimateItems, estimate);
  assert.equal(f.allocations.size, 0);
  assert.equal(f.repair.status, "承認待ち");
});

test("restore merges additional demand, rejects obsolete coverage and ignores free stock", async () => {
  const f = fixture([order(1, 11, 2, "excluded"), order(2, 11, 1)]);
  f.estimateItems[0].quantity = 3;
  f.stock.set(11, 1);
  f.estimateItems[0].quantity = 1;
  await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(1) }), OrderExclusionError);
  assert.deepEqual(f.writes, []);
  f.estimateItems[0].quantity = 3;
  await changeOrderExclusion(f.tx, { action: "restore", orders: select(1) });
  assert.deepEqual(f.orders.map(row => [row.id, row.status, row.quantity]), [[1, "exclusion_restored", 2], [2, "pending", 3]]);
  assert.equal(f.stock.get(11), 1);
});

test("an unlinked pending order can be restored as an unlinked order", async () => {
  const f = fixture([order(1, 11, 2, "pending", null)]);
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
  await changeOrderExclusion(f.tx, { action: "restore", orders: select(1) });
  assert.equal(f.orders[1].repairId, null);
  assert.equal(f.orders[1].quantity, 2);
});

test("legacy assignment coverage prevents restoring a requirement already supplied", async () => {
  const f = fixture([order(1, 11, 2, "excluded"), order(2, 11, 2, "assigned")], true);
  await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(1) }), OrderExclusionError);
  assert.deepEqual(f.writes, []);
  await reconcileRepairPartAllocations(f.tx, 7);
  assert.deepEqual(f.orders.map(row => row.status), ["exclusion_resolved", "assigned"]);
});

test("same-requirement save and approval honor exclusion, while additional demand is queued", async () => {
  for (const legacy of [false, true]) {
    const f = fixture([order(1, 11, 2, "excluded"), order(2, 22, 1)], legacy);
    await reconcileRepairPartAllocations(f.tx, 7);
    assert.deepEqual(f.orders.map(row => row.status), ["excluded", "pending"]);
    assert.equal(f.allocations.size, 0);
    f.repair.approvalStatus = "approved";
    const approved = await reconcileRepairPartAllocations(f.tx, 7, { allowAdvanceFromApproval: true });
    assert.equal(approved.status, "部品待ち(未注文)");
    assert.equal(approved.allRequiredPartsAllocated, false);
    const same = await reconcileRepairPartAllocations(f.tx, 7, { requestedStatus: "作業待ち" });
    assert.equal(same.status, "部品待ち(未注文)");
    assert.deepEqual(f.orders.map(row => row.status), ["excluded", "pending"]);
    f.estimateItems[0].quantity = 4;
    await reconcileRepairPartAllocations(f.tx, 7);
    assert.equal(f.orders[2].quantity, 2);
    assert.equal(f.orders[2].status, "pending");
    assert.equal(f.orders[1].quantity, 1);
  }
});

test("a reduced preapproval requirement retires excluded units; re-added demand is visible", async () => {
  const f = fixture([order(1, 11, 2, "excluded")]);
  f.estimateItems[0].quantity = 1;
  await syncExistingPendingRepairOrders(f.tx, 7);
  assert.equal(f.orders[0].quantity, 1);
  f.estimateItems[0].quantity = 2;
  await syncExistingPendingRepairOrders(f.tx, 7);
  assert.deepEqual(f.orders.map(row => [row.status, row.quantity]), [["excluded", 1], ["pending", 1]]);
  f.estimateItems[0].quantity = 0;
  await syncExistingPendingRepairOrders(f.tx, 7);
  assert.deepEqual(f.orders.map(row => row.status), ["exclusion_resolved", "cancelled"]);
  f.estimateItems[0].quantity = 3;
  await syncExistingPendingRepairOrders(f.tx, 7);
  assert.deepEqual(f.orders.filter(row => row.status === "pending").map(row => row.quantity), [3]);
});

test("last waiver advances approved workflow and restore reverses readiness, with no inventory writes", async () => {
  const f = fixture([order(1, 11, 2)]);
  f.estimateItems[1].quantity = 0;
  f.repair.approvalStatus = "approved";
  f.repair.status = "部品待ち(未注文)";
  const scheduler = () => workReadiness({
    status: f.repair.status, scheduleLocked: false, estimatedWorkMinutes: 30,
    planningBlocked: false, partsReadinessState: f.readiness().state,
  });
  assert.equal(f.readiness().state, "WAITING_UNKNOWN");
  f.stock.set(11, 2);
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
  assert.equal(f.repair.status, "作業待ち");
  assert.equal(f.readiness().state, "READY");
  assert.equal(f.readiness().allocatedQuantity, 0);
  assert.equal(f.readiness().waivedQuantity, 2);
  assert.equal(scheduler().kind, "ready");
  await changeOrderExclusion(f.tx, { action: "restore", orders: select(1) });
  assert.equal(f.repair.status, "部品待ち(未注文)");
  assert.equal(f.readiness().state, "WAITING_UNKNOWN");
  assert.equal(scheduler().kind, "excluded");
  assert.deepEqual(f.statusLogs, ["作業待ち", "部品待ち(未注文)"]);
  assert.deepEqual(f.writes, ["orders", "create", "order"]);
  assert.equal(f.stock.get(11), 2);
  assert.deepEqual([...f.allocations], []);
});

test("restore rejects protected or unverified dates before writing anything", async () => {
  const workDate = new Date("2026-12-04");
  for (const plan of ["locked AUTO", "mixed MANUAL", "date only", "unmatched summary"]) {
    const f = fixture([order(1, 11, 2, "excluded")]);
    Object.assign(f.repair, { status: "作業待ち", approvalStatus: "approved",
      scheduledDate: plan === "unmatched summary" ? new Date("2026-12-08") : workDate,
      scheduleLocked: plan === "locked AUTO" });
    f.estimateItems[1].quantity = 0;
    if (plan !== "date only") f.scheduleSegments.push({ repairId: 7, source: "AUTO", workDate });
    if (plan === "mixed MANUAL") {
      f.scheduleSegments.push({ repairId: 7, source: "MANUAL", workDate: new Date("2026-12-05") });
    }
    const before = structuredClone({ repair: f.repair, orders: f.orders, segments: f.scheduleSegments });
    await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(1) }),
      { status: 409, message: /作業予定.*(?:解除|調整).*発注を復元/ });
    assert.deepEqual({ repair: f.repair, orders: f.orders, segments: f.scheduleSegments }, before, plan);
    assert.deepEqual(f.writes, [], plan);
    assert.deepEqual(f.statusLogs, [], plan);
  }
});

test("restore leaves a committed plan alone when parts were already waiting", async () => {
  const f = fixture([order(1, 11, 2, "excluded"), order(2, 22, 1)]);
  const workDate = new Date("2026-12-04");
  Object.assign(f.repair, { status: "部品待ち(未注文)", approvalStatus: "approved", scheduledDate: workDate });
  f.scheduleSegments.push({ repairId: 7, source: "AUTO", workDate });
  assert.equal(f.readiness().isReady, false);
  await changeOrderExclusion(f.tx, { action: "restore", orders: select(1) });
  assert.equal(f.orders[0].status, "exclusion_restored");
  assert.equal(f.repair.scheduledDate, workDate);
  assert.deepEqual(f.writes, ["create", "order"]);
  assert.deepEqual(f.scheduleSegments, [{ repairId: 7, source: "AUTO", workDate }]);
});

test("obsolete masterless pending exclusion advances only when saved requirements are known covered", async () => {
  for (const coverage of ["reserved", "short", "legacy unknown"]) {
    const f = fixture([order(1, null, 1)], coverage === "legacy unknown");
    Object.assign(f.repair, { status: "部品待ち(未注文)", approvalStatus: "approved" });
    f.estimateItems[1].quantity = 0;
    if (coverage === "reserved") f.allocations.set(11, { partsMasterId: 11, state: "RESERVED", quantity: 2 });
    await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
    assert.equal(f.orders[0].status, "exclusion_resolved");
    assert.equal(f.repair.status, coverage === "reserved" ? "作業待ち" : "部品待ち(未注文)");
    assert.deepEqual(f.statusLogs, coverage === "reserved" ? ["作業待ち"] : []);
    assert.deepEqual(f.writes, ["orders"]);
  }
});

test("preapproval waiver persists through approval and unchanged saves even after stock becomes available", async () => {
  const f = fixture([order(1, 11, 2)]);
  f.estimateItems[1].quantity = 0;
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
  f.stock.set(11, 5);
  await reconcileRepairPartAllocations(f.tx, 7);
  assert.equal(f.repair.status, "承認待ち");
  assert.equal(f.repair.approvalStatus, "pending");
  assert.deepEqual(f.statusLogs, []);
  f.repair.approvalStatus = "approved";
  const result = await reconcileRepairPartAllocations(f.tx, 7, { allowAdvanceFromApproval: true });
  assert.equal(result.status, "作業待ち");
  assert.equal(result.allRequiredPartsAllocated, false);
  await reconcileRepairPartAllocations(f.tx, 7);
  assert.deepEqual(f.writes, ["orders"]);
  assert.equal(f.stock.get(11), 5);
  f.estimateItems[0].quantity = 8;
  await reconcileRepairPartAllocations(f.tx, 7);
  assert.equal(f.allocations.get(11)?.quantity, 5);
  assert.equal(f.orders[0].quantity, 2);
  assert.deepEqual(f.orders.filter(row => row.status === "pending").map(row => row.quantity), [1]);
});

test("an unapproved B2B repair already in parts waiting does not automatically advance due to a waiver", async () => {
  const f = fixture([order(1, 11, 2)]);
  f.repair.status = "部品待ち(未注文)";
  f.repair.customer.type = "business";
  f.estimateItems[1].quantity = 0;
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
  await reconcileRepairPartAllocations(f.tx, 7);
  assert.equal(f.repair.status, "部品待ち(未注文)");
  assert.equal(f.repair.approvalStatus, "pending");
  assert.deepEqual(f.statusLogs, []);
  assert.deepEqual(f.writes, ["orders"]);
});

test("mixed physical allocation, waiver and active orders keep the proper status and forecast", async () => {
  const f = fixture([order(1, 11, 1), { ...order(2, 11, 1, "ordered"), expectedArrivalDate: new Date("2026-12-10") },
    order(3, 22, 1, "received")]);
  Object.assign(f.repair, { status: "部品待ち(未注文)", approvalStatus: "approved" });
  f.estimateItems[0].quantity = 3;
  f.estimateItems[1].quantity = 0;
  f.allocations.set(11, { partsMasterId: 11, state: "RESERVED", quantity: 1 });
  f.stock.set(11, 4);
  await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
  assert.equal(f.repair.status, "部品待ち(注文済み)");
  assert.equal(f.readiness().state, "WAITING");
  assert.equal(f.readiness().partsReadyDate, "2026-12-10");
  assert.equal(f.readiness().allocatedQuantity, 1);
  await reconcileRepairPartAllocations(f.tx, 7);
  assert.equal(f.stock.get(11), 4);
  assert.equal(f.allocations.get(11)?.quantity, 1);
  assert.equal(f.orders[0].quantity, 1);
  assert.equal(f.orders[2].status, "received");
});

test("received assignment with a waiver still requires real stock for the received quantity", async () => {
  const f = fixture([order(1, 11, 1, "excluded"), order(2, 11, 1, "received")]);
  Object.assign(f.repair, { status: "部品入荷済み", approvalStatus: "approved" });
  f.estimateItems[1].quantity = 0;
  await assert.rejects(assertReceivedOrderCanBeAssigned(f.tx, { repairId: 7, partsMasterId: 11, quantity: 1 }));
  f.stock.set(11, 1);
  await assertReceivedOrderCanBeAssigned(f.tx, { repairId: 7, partsMasterId: 11, quantity: 1 });
  f.orders[1].status = "assigned";
  await reconcileRepairPartAllocations(f.tx, 7, { requiredAllocationPartsMasterIds: [11] });
  assert.equal(f.repair.status, "作業待ち");
  assert.equal(f.stock.get(11), 0);
  assert.equal(f.readiness().allocatedQuantity, 1);
  assert.equal(f.readiness().waivedQuantity, 1);
});

test("assigning a received unit preserves the same part's waiver and separate incoming order", async () => {
  const f = fixture([order(1, 11, 1, "excluded"), order(2, 11, 1, "received"), order(3, 11, 1, "ordered")]);
  Object.assign(f.repair, { status: "部品待ち(注文済み)", approvalStatus: "approved" });
  f.estimateItems[0].quantity = 3;
  f.estimateItems[1].quantity = 0;
  f.stock.set(11, 1);
  await assertReceivedOrderCanBeAssigned(f.tx, { repairId: 7, partsMasterId: 11, quantity: 1 });
  f.orders[1].status = "assigned";
  await reconcileRepairPartAllocations(f.tx, 7, { requiredAllocationPartsMasterIds: [11] });
  assert.equal(f.stock.get(11), 0);
  assert.equal(f.readiness().allocatedQuantity, 1);
  assert.equal(f.readiness().waivedQuantity, 1);
  assert.deepEqual(f.orders.map(row => row.status), ["excluded", "assigned", "ordered"]);
  assert.equal(f.repair.status, "部品待ち(注文済み)");
});

test("restore rejects started work even if the current status was set back", async () => {
  const f = fixture([order(1, 11, 2, "excluded")]);
  f.estimateItems[1].quantity = 0;
  const workDate = new Date("2026-12-04");
  f.repair.scheduledDate = workDate;
  f.scheduleSegments.push({ repairId: 7, source: "AUTO", workDate });
  for (const status of ["作業中", "作業完了", "納品済み", "キャンセル返却", "作業待ち"]) {
    f.repair.status = status;
    if (status === "作業待ち") f.repair.workTimeSessions.push({ id: 1 });
    await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(1) }), /作業開始前/);
  }
  assert.deepEqual(f.writes, []);
  assert.equal(f.repair.scheduledDate, workDate);
  assert.equal(f.scheduleSegments.length, 1);
});

test("completion and delivery retain fulfilled waivers alongside consumed parts", async () => {
  const f = fixture([order(1, 11, 1, "excluded")]);
  Object.assign(f.repair, { status: "作業中", approvalStatus: "approved" });
  f.estimateItems[1].quantity = 0;
  f.allocations.set(11, { partsMasterId: 11, state: "CONSUMED", quantity: 1 });
  f.stock.set(11, 4);
  for (const requestedStatus of ["作業完了", "納品済み"]) {
    await reconcileRepairPartAllocations(f.tx, 7, { requestedStatus });
    assert.equal(f.repair.status, requestedStatus);
    assert.equal(f.readiness().waivedQuantity, 1);
    assert.equal(f.readiness().allocatedQuantity, 1);
  }
  assert.equal(f.stock.get(11), 4);
  assert.deepEqual(f.writes, []);
  await assert.rejects(changeOrderExclusion(f.tx, { action: "restore", orders: select(1) }), /作業開始前/);
});

test("cancellation retires the waiver without reserving stock even on a repeated save", async () => {
  const f = fixture([order(1, 11, 2, "excluded")]);
  Object.assign(f.repair, { status: "作業待ち", approvalStatus: "approved" });
  f.estimateItems[1].quantity = 0;
  f.stock.set(11, 4);
  for (let saves = 0; saves < 2; saves++) {
    await reconcileRepairPartAllocations(f.tx, 7, { requestedStatus: "キャンセル" });
    assert.equal(f.orders[0].status, "exclusion_resolved");
    assert.equal(f.stock.get(11), 4);
  }
  assert.deepEqual(f.writes, ["order"]);
});

test("legacy waiver needs known saved demand and legacy assignment coverage", async () => {
  for (const ambiguous of [false, true]) {
    const f = fixture([order(1, 11, 2), order(2, 22, 1, "assigned")], true);
    Object.assign(f.repair, { status: "部品待ち(未注文)", approvalStatus: "approved" });
    if (ambiguous) f.estimateItems.push({ partsMasterId: null, quantity: 1, type: "part", unitPrice: 100 });
    assert.equal(f.readiness().state, "LEGACY_UNKNOWN");
    await changeOrderExclusion(f.tx, { action: "exclude", orders: select(1) });
    assert.equal(f.repair.status, ambiguous ? "部品待ち(未注文)" : "作業待ち");
    assert.equal(f.readiness().state, ambiguous ? "LEGACY_UNKNOWN" : "READY");
    assert.equal(f.readiness().allocatedQuantity, 0);
  }
});

test("ordinary transitions keep order, receipt and assignment, with exclusion confined to its endpoint", () => {
  for (const [from, to] of [["pending", "ordered"], ["ordered", "received"], ["received", "assigned"],
    ["received", "received"], ["ordered", undefined]] as const) assert.doesNotThrow(() => assertOrderTransition(from, to));
  for (const [from, to] of [["excluded", "ordered"], ["exclusion_restored", "pending"], ["assigned", "received"],
    ["pending", "excluded"], ["ordered", "pending"], ["received", "ordered"], ["excluded", undefined]] as const) {
    assert.throws(() => assertOrderTransition(from, to), { status: 409 });
  }
  const adminRoute = readFileSync("src/app/api/orders/exclusion/route.ts", "utf8");
  assert.ok(adminRoute.indexOf("await requireAdminApi()") < adminRoute.indexOf("prisma.$transaction"));
  assert.match(adminRoute, /\$transaction\(tx => changeOrderExclusion\(tx, input\)/);
});
