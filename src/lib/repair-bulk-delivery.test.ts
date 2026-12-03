import assert from "node:assert/strict";
import test from "node:test";
import type { PrismaClient } from "@prisma/client";
import { bulkDeliveryFailure, deliverSelectedRepairs, parseBulkDeliveryRequest, previewBulkDelivery } from "./repair-bulk-delivery";
import { shipmentTagReleaseFailure } from "./shipment-tag-release";

const status = (error: unknown) => shipmentTagReleaseFailure(error).status;
const input = { confirmed: true as const, releaseTags: true, repairIds: [10, 11], snapshot: [
  { repairId: 10, assignmentId: 100, physicalTagId: 1 },
  { repairId: 11, assignmentId: null, physicalTagId: null },
], statusSnapshot: [{ repairId: 10, status: "作業完了" }, { repairId: 11, status: "作業完了" }], acknowledgedUnissuedRepairIds: [] };

function fixture(ids: number[] = [10, 11]) {
  let repairs = ids.map(id => ({ id, inquiryNumber: `R-${id}`, status: "作業完了", deliveryDateActual: null as Date | null, deliveryNoteId: id as number | null,
    returnReason: `理由-${id}`, returnEstimate: { totalAmount: id * 100 }, refund: { amount: id * 10 },
    returnHistory: [{ status: "キャンセル返却", changedBy: 7 }],
    shipmentRepairs: [] as { shipment: { direction: string; status: string; deliveredAt: Date | null } }[] }));
  let assignments = [{ id: 100, repairId: 10, physicalTagId: 1, releasedAt: null as Date | null,
    releasedBy: null as number | null, releaseReason: null as string | null, physicalTag: { shortCode: "PT-1", status: "ACTIVE" } }];
  let logs: { repairId: number; status: string; changedBy: number }[] = [];
  let failRelease = false, failStatus = false, failLog = false;
  const calls: Record<string, number> = {};
  const count = (name: string) => { calls[name] = (calls[name] ?? 0) + 1; };
  const db = { $transaction: async (callback: (tx: any) => Promise<any>) => {
    const stagedRepairs = structuredClone(repairs), stagedAssignments = structuredClone(assignments), stagedLogs = structuredClone(logs);
    const tx = {
      $queryRaw: async () => { count("lock"); return stagedRepairs.map(row => ({ id: row.id })); },
      repair: {
        findMany: async (args: any) => { count("repairRead"); return stagedRepairs.filter(row => args.where.id.in.includes(row.id)); },
        updateMany: async (args: any) => {
          count("repairWrite");
          const matches = stagedRepairs.filter(row => args.where.id.in.includes(row.id) && args.where.status.in.includes(row.status));
          const rows = failStatus ? matches.slice(0, -1) : matches;
          for (const row of rows) Object.assign(row, args.data);
          return { count: rows.length };
        },
      },
      repairStatusLog: { createMany: async (args: any) => {
        count("logWrite");
        const rows = failLog ? args.data.slice(0, -1) : args.data;
        stagedLogs.push(...rows);
        return { count: rows.length };
      } },
      physicalTagAssignment: {
        findMany: async (args: any) => { count("tagRead"); return stagedAssignments.filter(row => args.where.repairId.in.includes(row.repairId) && !row.releasedAt); },
        updateMany: async (args: any) => {
          count("tagWrite");
          if (failRelease) return { count: 0 };
          const rows = stagedAssignments.filter(item => args.where.OR.some((target: any) =>
            item.id === target.id && item.repairId === target.repairId && item.physicalTagId === target.physicalTagId) &&
            !item.releasedAt && item.physicalTag.status === "ACTIVE");
          for (const row of rows) Object.assign(row, args.data);
          return { count: rows.length };
        },
      },
    };
    const result = await callback(tx);
    repairs = stagedRepairs; assignments = stagedAssignments; logs = stagedLogs;
    return result;
  } } as unknown as PrismaClient;
  return { db, calls, get repairs() { return repairs; }, get assignments() { return assignments; },
    get logs() { return logs; }, failRelease() { failRelease = true; }, failStatus() { failStatus = true; },
    failLog() { failLog = true; } };
}

test("request requires confirmation, bounded IDs and complete assignment snapshot", () => {
  assert.deepEqual(parseBulkDeliveryRequest(input), input);
  for (const bad of [{ ...input, confirmed: false }, { ...input, releaseTags: "yes" },
    { ...input, acknowledgedUnissuedRepairIds: undefined }, { ...input, acknowledgedUnissuedRepairIds: null },
    { ...input, acknowledgedUnissuedRepairIds: [10, 10] }, { ...input, acknowledgedUnissuedRepairIds: [99] },
    { ...input, acknowledgedUnissuedRepairIds: [10, "11"] },
    { ...input, snapshot: input.snapshot.slice(0, 1) }, { ...input, repairIds: [10, 10] },
    { ...input, statusSnapshot: undefined }, { ...input, statusSnapshot: input.statusSnapshot.slice(0, 1) },
    { ...input, statusSnapshot: [{ repairId: 10, status: "作業完了" }, { repairId: 10, status: "作業完了" }] },
    { ...input, statusSnapshot: [{ repairId: 10, status: "作業中" }, input.statusSnapshot[1]] }]) {
    assert.throws(() => parseBulkDeliveryRequest(bad), error => status(error) === 400);
  }
});

test("preview identifies mixed and all unissued repairs including returns without extra reads", async () => {
  const f = fixture();
  assert.deepEqual((await previewBulkDelivery(f.db, input.repairIds)).unissuedRepairIds, []);
  f.repairs[1].deliveryNoteId = null;
  f.repairs[1].status = "キャンセル返却";
  assert.deepEqual((await previewBulkDelivery(f.db, input.repairIds)).unissuedRepairIds, [11]);
  f.repairs[0].deliveryNoteId = null;
  f.repairs[0].status = "修理不可返却";
  const finalPreview = await previewBulkDelivery(f.db, input.repairIds);
  assert.deepEqual(finalPreview.unissuedRepairIds, [10, 11]);
  assert.equal(f.calls.repairRead, 6); // Existing tag inspection also reads repairs once per preview.
  await deliverSelectedRepairs(f.db, { ...input, releaseTags: false,
    statusSnapshot: finalPreview.statusSnapshot, acknowledgedUnissuedRepairIds: [11, 10] }, 42);
  assert.equal(f.logs.length, 2);
});

test("mixed issued and unissued repairs require the exact acknowledged subset", async () => {
  const f = fixture();
  f.repairs[1].deliveryNoteId = null;
  const preview = await previewBulkDelivery(f.db, input.repairIds);
  assert.deepEqual(preview.unissuedRepairIds, [11]);
  await assert.rejects(() => deliverSelectedRepairs(f.db,
    { ...input, acknowledgedUnissuedRepairIds: [] }, 42), error => status(error) === 409);
  assert.equal(f.calls.repairWrite ?? 0, 0);
  assert.equal(f.logs.length, 0);
  await deliverSelectedRepairs(f.db, { ...input, acknowledgedUnissuedRepairIds: [11] }, 42);
  assert.equal(f.logs.length, 2);
});

test("issuance changes in either direction reject before writes", async () => {
  for (const initiallyUnissued of [false, true]) {
    const f = fixture();
    if (initiallyUnissued) f.repairs[0].deliveryNoteId = null;
    const preview = await previewBulkDelivery(f.db, input.repairIds);
    f.repairs[0].deliveryNoteId = initiallyUnissued ? 10 : null;
    await assert.rejects(() => deliverSelectedRepairs(f.db,
      { ...input, acknowledgedUnissuedRepairIds: preview.unissuedRepairIds }, 42),
      error => status(error) === 409 && String((error as Error).message).includes("再プレビュー"));
    assert.equal(f.calls.repairWrite ?? 0, 0);
    assert.equal(f.calls.tagWrite ?? 0, 0);
    assert.equal(f.logs.length, 0);
  }
});

test("acknowledging an issued repair rejects before writes", async () => {
  const f = fixture();
  await assert.rejects(() => deliverSelectedRepairs(f.db,
    { ...input, acknowledgedUnissuedRepairIds: [10] }, 42), error => status(error) === 409);
  assert.equal(f.calls.repairWrite ?? 0, 0);
  assert.equal(f.logs.length, 0);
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
  await deliverSelectedRepairs(f.db, { ...input, statusSnapshot: preview.statusSnapshot, acknowledgedUnissuedRepairIds: preview.unissuedRepairIds }, 42);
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
    statusSnapshot: preview.statusSnapshot, acknowledgedUnissuedRepairIds: preview.unissuedRepairIds }, 42);
  assert.deepEqual(f.repairs.map(row => row.status), ["納品済み", "納品済み", "納品済み"]);
});

test("eligible status changed after preview rejects without writes", async () => {
  const f = fixture();
  const preview = await previewBulkDelivery(f.db, input.repairIds);
  f.repairs[1].status = "キャンセル返却";
  await assert.rejects(() => deliverSelectedRepairs(f.db, { ...input, statusSnapshot: preview.statusSnapshot, acknowledgedUnissuedRepairIds: preview.unissuedRepairIds }, 42),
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
  assert.deepEqual(await deliverSelectedRepairs(f.db, input, 42), { deliveredCount: 2, releasedCount: 1, skippedCount: 1 });
  assert.deepEqual(f.repairs.map(row => row.status), ["納品済み", "納品済み"]);
  assert.ok(f.repairs.every(row => row.deliveryDateActual instanceof Date));
  assert.equal(f.assignments[0].releasedBy, 42);
  assert.equal(f.assignments[0].physicalTag.status, "ACTIVE");
  assert.equal(f.assignments[0].physicalTagId, 1);
  assert.equal(f.assignments[0].id, 100);
  assert.deepEqual(f.logs.map(row => row.repairId), [10, 11]);
  await assert.rejects(() => deliverSelectedRepairs(f.db, input, 42), error => status(error) === 409);
});

test("unchecked release keeps assignment; no tag is a valid no-op", async () => {
  const f = fixture();
  assert.equal((await deliverSelectedRepairs(f.db, { ...input, releaseTags: false }, 42)).releasedCount, 0);
  assert.equal(f.assignments[0].releasedAt, null);
  const empty = fixture();
  empty.assignments.splice(0);
  const noTags = { ...input, snapshot: input.snapshot.map(row => ({ repairId: row.repairId, assignmentId: null, physicalTagId: null })) };
  assert.equal((await deliverSelectedRepairs(empty.db, noTags, 42)).skippedCount, 2);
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
  await deliverSelectedRepairs(f.db, { ...input, releaseTags: false }, 42);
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
    await assert.rejects(() => deliverSelectedRepairs(f.db, input, 42), error => status(error) === 409);
    assert.equal(f.logs.length, 0);
    assert.ok(f.repairs.every(row => row.deliveryDateActual === null));
  }
});

test("failed tag release rolls back mixed statuses and dates", async () => {
  const f = fixture(); f.failRelease();
  f.repairs[1].status = "キャンセル返却";
  const preview = await previewBulkDelivery(f.db, input.repairIds);
  await assert.rejects(() => deliverSelectedRepairs(f.db, { ...input, statusSnapshot: preview.statusSnapshot, acknowledgedUnissuedRepairIds: preview.unissuedRepairIds }, 42), error => status(error) === 409);
  assert.deepEqual(f.repairs.map(row => row.status), ["作業完了", "キャンセル返却"]);
  assert.ok(f.repairs.every(row => row.deliveryDateActual === null));
  assert.equal(f.assignments[0].releasedAt, null);
  assert.equal(f.logs.length, 0);
});

test("16 mixed repairs finalize in bounded round trips without part or financial writes", async () => {
  const ids = Array.from({ length: 16 }, (_, index) => index + 10);
  const f = fixture(ids);
  f.repairs.forEach((row, index) => { row.status = ["作業完了", "修理不可返却", "キャンセル返却"][index % 3]; });
  const existing = new Date("2026-11-01T00:00:00Z");
  const shipped = new Date("2026-11-02T00:00:00Z");
  f.repairs[0].deliveryDateActual = existing;
  f.repairs[1].shipmentRepairs.push({ shipment: { direction: "OUTBOUND", status: "DELIVERED", deliveredAt: shipped } });
  const preview = await previewBulkDelivery(f.db, ids);
  const before = f.repairs.map(row => ({ returnReason: row.returnReason, returnEstimate: structuredClone(row.returnEstimate),
    refund: structuredClone(row.refund), returnHistory: structuredClone(row.returnHistory) }));
  for (let i = 1; i < 8; i++) f.assignments.push({ ...structuredClone(f.assignments[0]), id: 100 + i,
    repairId: ids[i], physicalTagId: i + 1 });
  const updatedPreview = await previewBulkDelivery(f.db, ids);
  const beforeCalls = { ...f.calls };
  const result = await deliverSelectedRepairs(f.db, { confirmed: true, releaseTags: true, repairIds: ids,
    snapshot: updatedPreview.rows.map(row => ({ repairId: row.repairId, assignmentId: row.assignmentId,
      physicalTagId: row.physicalTagId })), statusSnapshot: preview.statusSnapshot, acknowledgedUnissuedRepairIds: preview.unissuedRepairIds }, 42);
  assert.deepEqual(result, { deliveredCount: 16, releasedCount: 8, skippedCount: 8 });
  assert.equal(f.repairs[0].deliveryDateActual?.toISOString(), existing.toISOString());
  assert.equal(f.repairs[1].deliveryDateActual?.toISOString(), shipped.toISOString());
  assert.deepEqual(f.repairs.map(row => ({ returnReason: row.returnReason, returnEstimate: row.returnEstimate,
    refund: row.refund, returnHistory: row.returnHistory })), before);
  assert.equal(f.logs.length, 16);
  assert.ok(f.logs.every(row => row.changedBy === 42 && row.status === "納品済み"));
  assert.ok(f.assignments.every(row => row.releasedBy === 42 && row.physicalTag.status === "ACTIVE"));
  const delta = (name: string) => (f.calls[name] ?? 0) - (beforeCalls[name] ?? 0);
  assert.deepEqual(["lock", "repairRead", "tagRead", "repairWrite", "logWrite", "tagWrite"].map(delta), [1, 2, 1, 3, 1, 1]);
});

test("100 mixed repairs use bounded writes and rollback on status or log count mismatch", async () => {
  const ids = Array.from({ length: 100 }, (_, index) => index + 10);
  const base = fixture(ids);
  base.repairs.forEach((row, index) => { row.status = ["作業完了", "修理不可返却", "キャンセル返却"][index % 3]; });
  const preview = await previewBulkDelivery(base.db, ids);
  const request = { confirmed: true as const, releaseTags: false, repairIds: ids,
    snapshot: preview.rows.map(row => ({ repairId: row.repairId, assignmentId: row.assignmentId,
      physicalTagId: row.physicalTagId })), statusSnapshot: preview.statusSnapshot, acknowledgedUnissuedRepairIds: preview.unissuedRepairIds };
  for (const failure of ["status", "log"] as const) {
    const f = fixture(ids);
    f.repairs.forEach((row, index) => { row.status = request.statusSnapshot[index].status; });
    if (failure === "status") f.failStatus(); else f.failLog();
    await assert.rejects(() => deliverSelectedRepairs(f.db, request, 42), error => status(error) === 409);
    assert.ok(f.repairs.every(row => row.status !== "納品済み" && row.deliveryDateActual === null));
    assert.equal(f.logs.length, 0);
  }
  const good = fixture(ids);
  good.repairs.forEach((row, index) => { row.status = request.statusSnapshot[index].status; });
  await deliverSelectedRepairs(good.db, request, 42);
  assert.equal(good.logs.length, 100);
  assert.deepEqual(["lock", "repairRead", "tagRead", "repairWrite", "logWrite", "tagWrite"].map(name => good.calls[name] ?? 0),
    [1, 2, 1, 1, 1, 0]);
});

test("transaction timeout maps to safe retry guidance without retrying", () => {
  assert.deepEqual(bulkDeliveryFailure({ code: "P2028" }), {
    status: 503, message: "一括納品の処理時間が上限に達しました。処理結果を一覧で確認し、必要なら再度プレビューしてください。",
  });
  assert.equal(bulkDeliveryFailure({ code: "P2034" }).status, 409);
});
