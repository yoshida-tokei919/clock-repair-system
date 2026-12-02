import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { deliverSelectedRepairs, parseBulkDeliveryRequest, previewBulkDelivery } from "./repair-bulk-delivery";
import { shipmentTagReleaseFailure } from "./shipment-tag-release";
import type { persistManualRepairStatus } from "./repair-manual-status";

const status = (error: unknown) => shipmentTagReleaseFailure(error).status;
const input = { confirmed: true as const, releaseTags: true, repairIds: [10, 11], snapshot: [
  { repairId: 10, assignmentId: 100, physicalTagId: 1 },
  { repairId: 11, assignmentId: null, physicalTagId: null },
], statusSnapshot: [{ repairId: 10, status: "作業完了" }, { repairId: 11, status: "作業完了" }] };

function fixture() {
  let repairs = [10, 11].map(id => ({ id, inquiryNumber: `R-${id}`, status: "作業完了", deliveryDateActual: null as Date | null,
    returnReason: `理由-${id}`, returnEstimate: { totalAmount: id * 100 }, refund: { amount: id * 10 },
    returnHistory: [{ status: "キャンセル返却", changedBy: 7 }],
    shipmentRepairs: [] as { shipment: { direction: string; status: string; deliveredAt: Date | null } }[] }));
  let assignments = [{ id: 100, repairId: 10, physicalTagId: 1, releasedAt: null as Date | null,
    releasedBy: null as number | null, releaseReason: null as string | null, physicalTag: { shortCode: "PT-1", status: "ACTIVE" } }];
  let logs: { repairId: number; status: string; changedBy: number }[] = [];
  let failRelease = false;
  const db = { $transaction: async (callback: (tx: any) => Promise<any>) => {
    const stagedRepairs = structuredClone(repairs), stagedAssignments = structuredClone(assignments), stagedLogs = structuredClone(logs);
    const tx = {
      $queryRaw: async () => [{ id: 1 }],
      recordLog: (row: { repairId: number; status: string; changedBy: number }) => stagedLogs.push(row),
      repair: {
        findMany: async (args: any) => stagedRepairs.filter(row => args.where.id.in.includes(row.id)),
        update: async (args: any) => {
          const row = stagedRepairs.find(item => item.id === args.where.id)!;
          Object.assign(row, args.data);
          return row;
        },
      },
      physicalTagAssignment: {
        findMany: async (args: any) => stagedAssignments.filter(row => args.where.repairId.in.includes(row.repairId) && !row.releasedAt),
        updateMany: async (args: any) => {
          if (failRelease) return { count: 0 };
          const row = stagedAssignments.find(item => item.id === args.where.id && item.repairId === args.where.repairId &&
            item.physicalTagId === args.where.physicalTagId && !item.releasedAt && item.physicalTag.status === "ACTIVE");
          if (!row) return { count: 0 };
          Object.assign(row, args.data);
          return { count: 1 };
        },
      },
    };
    const result = await callback(tx);
    repairs = stagedRepairs; assignments = stagedAssignments; logs = stagedLogs;
    return result;
  } } as unknown as PrismaClient;
  const persist = (async (tx: any, repairId: number, requestedStatus: string, adminId: number) => {
    const row = await tx.repair.update({ where: { id: repairId }, data: { status: requestedStatus } });
    tx.recordLog({ repairId, status: requestedStatus, changedBy: adminId });
    return { repair: row };
  }) as unknown as typeof persistManualRepairStatus;
  return { db, persist, get repairs() { return repairs; }, get assignments() { return assignments; },
    get logs() { return logs; }, failRelease() { failRelease = true; } };
}

test("request requires confirmation, bounded IDs and complete assignment snapshot", () => {
  assert.deepEqual(parseBulkDeliveryRequest(input), input);
  for (const bad of [{ ...input, confirmed: false }, { ...input, releaseTags: "yes" },
    { ...input, snapshot: input.snapshot.slice(0, 1) }, { ...input, repairIds: [10, 10] },
    { ...input, statusSnapshot: undefined }, { ...input, statusSnapshot: input.statusSnapshot.slice(0, 1) },
    { ...input, statusSnapshot: [{ repairId: 10, status: "作業完了" }, { repairId: 10, status: "作業完了" }] },
    { ...input, statusSnapshot: [{ repairId: 10, status: "作業中" }, input.statusSnapshot[1]] }]) {
    assert.throws(() => parseBulkDeliveryRequest(bad), error => status(error) === 400);
  }
});

test("mixed terminal statuses deliver while retaining return fields and history", async () => {
  const f = fixture();
  f.repairs[0].status = "キャンセル返却";
  f.repairs[1].status = "修理不可返却";
  const before = f.repairs.map(row => ({ reason: row.returnReason, estimate: structuredClone(row.returnEstimate),
    refund: structuredClone(row.refund), history: structuredClone(row.returnHistory) }));
  const preview = await previewBulkDelivery(f.db, input.repairIds);
  assert.equal(preview.deliverable, true);
  assert.deepEqual(preview.statusSnapshot.map(row => row.status), ["キャンセル返却", "修理不可返却"]);
  await deliverSelectedRepairs(f.db, { ...input, statusSnapshot: preview.statusSnapshot }, 42, f.persist);
  assert.deepEqual(f.repairs.map(row => row.status), ["納品済み", "納品済み"]);
  assert.deepEqual(f.repairs.map(row => ({ reason: row.returnReason, estimate: row.returnEstimate,
    refund: row.refund, history: row.returnHistory })), before);
  assert.deepEqual(f.logs.map(row => row.status), ["納品済み", "納品済み"]);
});

test("all three terminal statuses are accepted together", async () => {
  const f = fixture();
  f.repairs[1].status = "修理不可返却";
  f.repairs.push({ ...structuredClone(f.repairs[1]), id: 12, inquiryNumber: "R-12", status: "キャンセル返却" });
  const repairIds = [10, 11, 12];
  const preview = await previewBulkDelivery(f.db, repairIds);
  assert.deepEqual(preview.statusSnapshot.map(row => row.status), ["作業完了", "修理不可返却", "キャンセル返却"]);
  await deliverSelectedRepairs(f.db, { ...input, repairIds,
    snapshot: [...input.snapshot, { repairId: 12, assignmentId: null, physicalTagId: null }],
    statusSnapshot: preview.statusSnapshot }, 42, f.persist);
  assert.deepEqual(f.repairs.map(row => row.status), ["納品済み", "納品済み", "納品済み"]);
});

test("eligible status changed after preview rejects without writes", async () => {
  const f = fixture();
  const preview = await previewBulkDelivery(f.db, input.repairIds);
  f.repairs[1].status = "キャンセル返却";
  await assert.rejects(() => deliverSelectedRepairs(f.db, { ...input, statusSnapshot: preview.statusSnapshot }, 42, f.persist),
    error => status(error) === 409);
  assert.deepEqual(f.repairs.map(row => row.status), ["作業完了", "キャンセル返却"]);
  assert.equal(f.logs.length, 0);
});

test("delivery records status and date, releases active assignment, preserves tag identity and history", async () => {
  const f = fixture();
  const preview = await previewBulkDelivery(f.db, input.repairIds);
  assert.equal(preview.deliverable, true);
  assert.equal(preview.eligibleCount, 1);
  assert.equal(preview.skippedCount, 1);
  assert.deepEqual(await deliverSelectedRepairs(f.db, input, 42, f.persist), { deliveredCount: 2, releasedCount: 1, skippedCount: 1 });
  assert.deepEqual(f.repairs.map(row => row.status), ["納品済み", "納品済み"]);
  assert.ok(f.repairs.every(row => row.deliveryDateActual instanceof Date));
  assert.equal(f.assignments[0].releasedBy, 42);
  assert.equal(f.assignments[0].physicalTag.status, "ACTIVE");
  assert.equal(f.assignments[0].physicalTagId, 1);
  assert.equal(f.assignments[0].id, 100);
  assert.deepEqual(f.logs.map(row => row.repairId), [10, 11]);
  await assert.rejects(() => deliverSelectedRepairs(f.db, input, 42, f.persist), error => status(error) === 409);
});

test("unchecked release keeps assignment; no tag is a valid no-op", async () => {
  const f = fixture();
  assert.equal((await deliverSelectedRepairs(f.db, { ...input, releaseTags: false }, 42, f.persist)).releasedCount, 0);
  assert.equal(f.assignments[0].releasedAt, null);
  const empty = fixture();
  empty.assignments.splice(0);
  const noTags = { ...input, snapshot: input.snapshot.map(row => ({ repairId: row.repairId, assignmentId: null, physicalTagId: null })) };
  assert.equal((await deliverSelectedRepairs(empty.db, noTags, 42, empty.persist)).skippedCount, 2);
});

test("recorded delivery date wins; otherwise latest completed outbound shipment timestamp is used", async () => {
  const f = fixture();
  const recorded = new Date("2026-09-01T12:00:00Z");
  const first = new Date("2026-10-01T12:00:00Z");
  const latest = new Date("2026-10-03T12:00:00Z");
  f.repairs[0].deliveryDateActual = recorded;
  for (const repair of f.repairs) {
    repair.shipmentRepairs.push(
      { shipment: { direction: "OUTBOUND", status: "DELIVERED", deliveredAt: latest } },
      { shipment: { direction: "OUTBOUND", status: "DELIVERED", deliveredAt: first } },
      { shipment: { direction: "INBOUND", status: "DELIVERED", deliveredAt: new Date("2026-11-01T12:00:00Z") } },
    );
  }
  await deliverSelectedRepairs(f.db, { ...input, releaseTags: false }, 42, f.persist);
  assert.deepEqual(f.repairs.map(row => row.deliveryDateActual), [recorded, latest]);
});

test("mixed status, active shipment and changed tag reject before any write", async () => {
  for (const change of [
    (f: ReturnType<typeof fixture>) => { f.repairs[1].status = "作業中"; },
    (f: ReturnType<typeof fixture>) => { f.repairs[0].shipmentRepairs.push({ shipment: { direction: "OUTBOUND", status: "READY", deliveredAt: null } }); },
    (f: ReturnType<typeof fixture>) => { f.repairs[0].shipmentRepairs.push({ shipment: { direction: "OUTBOUND", status: "DELIVERED", deliveredAt: null } }); },
    (f: ReturnType<typeof fixture>) => { f.assignments[0].id = 101; },
    (f: ReturnType<typeof fixture>) => { f.assignments.push({ ...structuredClone(f.assignments[0]), id: 102 }); },
    (f: ReturnType<typeof fixture>) => { f.assignments[0].physicalTag.status = "RETIRED"; },
  ]) {
    const f = fixture(); change(f);
    await assert.rejects(() => deliverSelectedRepairs(f.db, input, 42, f.persist), error => status(error) === 409);
    assert.equal(f.logs.length, 0);
    assert.ok(f.repairs.every(row => row.deliveryDateActual === null));
  }
});

test("failed tag release rolls back mixed statuses and dates", async () => {
  const f = fixture(); f.failRelease();
  f.repairs[1].status = "キャンセル返却";
  const preview = await previewBulkDelivery(f.db, input.repairIds);
  await assert.rejects(() => deliverSelectedRepairs(f.db, { ...input, statusSnapshot: preview.statusSnapshot }, 42, f.persist), error => status(error) === 409);
  assert.deepEqual(f.repairs.map(row => row.status), ["作業完了", "キャンセル返却"]);
  assert.ok(f.repairs.every(row => row.deliveryDateActual === null));
  assert.equal(f.assignments[0].releasedAt, null);
  assert.equal(f.logs.length, 0);
});
