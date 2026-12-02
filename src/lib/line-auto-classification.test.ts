import assert from "node:assert/strict";
import test from "node:test";
import { applyAutoRouting, AutoRoutingStaleError, pendingAutoRouting } from "./line-auto-classification";
import { PostIntakeRoutingInputError } from "./post-intake-routing";

const targetAt = new Date("2026-12-02T00:00:00Z");
const priorAt = new Date("2026-12-01T00:00:00Z");
const targetText = "Thanks, when will it be ready?";
const priorText = "The crown repair is in progress.";

function repairRow(id: number, overrides = {}) {
  return {
    id, inquiryNumber: `T-${id}`, customerId: 3, status: "修理中", approvalStatus: "approved",
    receptionDate: priorAt, updatedAt: priorAt, deliveryDateExpected: null, deliveryDateActual: null,
    workSummary: "Crown repair", internalNotes: "synthetic private note",
    watch: { customerId: 3, brand: { name: "Sample" }, model: null, modelNameInput: "Model A",
      reference: { name: "Sample Ref" }, caseReference: null, serialNumber: "synthetic serial" },
    estimate: { issuedDate: priorAt, isActive: true, items: [{ itemName: "Crown replacement" }],
      totalAmount: 999 },
    ...overrides,
  };
}

function historyRow(id: number, overrides = {}) {
  return {
    id, lineUserId: 10, customerId: 3, inquiryId: 4, inquiryLineUserId: 10, inquiryCustomerId: 3,
    body: priorText, direction: "OUTBOUND", messageType: "TEXT", createdAt: priorAt, sentAt: priorAt,
    receivedAt: null, classification: null, postIntakeRouting: null,
    confirmedLineManagerSendOutbox: {
      status: "CONFIRMED", inquiryId: 4, lineManagerChat: { lineUserId: 10 },
      sourceRepair: { id: 21, customerId: 3 },
    },
    ...overrides,
  };
}

function fixture() {
  const state = {
    customerId: 3, inquiryCustomerId: 3, inquiryLineUserId: 10,
    routing: false, classificationSource: null as null | "MANUAL" | "AI", classificationLinks: [] as number[],
    repairs: [repairRow(21), repairRow(22)], history: [historyRow(6)],
    text: targetText, writes: 0, linked: [] as number[], transactionIsolation: undefined as string | undefined,
    afterLock: undefined as undefined | (() => void),
  };
  const message = () => ({
    id: 7, lineUserId: 10, inquiryId: 5, body: state.text, createdAt: targetAt, receivedAt: targetAt,
    direction: "INBOUND", messageType: "TEXT", postIntakeRouting: state.routing ? { id: 80 } : null,
    classification: state.classificationSource ? { source: state.classificationSource, repairLinks: state.classificationLinks.map((repairId) => ({ repairId })) } : null,
    lineUser: { linkedCustomerId: state.customerId },
    inquiry: { lineUserId: state.inquiryLineUserId, lineUser: { linkedCustomerId: state.inquiryCustomerId } },
  });
  const inquiryMessage = {
    findMany: async ({ where, take, select }: any) => {
      if (where.id?.gt !== undefined) return where.id.gt < 7 ? [{ id: 7 }] : [];
      const filterLinks = (links: any, filter: any) => links && { ...links, repairLinks: links.repairLinks
        .filter(({ repairCustomerId }: any) => repairCustomerId === filter.where.repair.customerId).slice(0, filter.take) };
      return state.history.filter((row) =>
        row.id !== where.id.not && row.lineUserId === where.lineUserId && row.customerId === where.lineUser.linkedCustomerId &&
        row.inquiryLineUserId === where.inquiry.lineUserId && row.inquiryCustomerId === where.inquiry.lineUser.linkedCustomerId &&
        where.OR.some((condition: any) => {
          if (row.direction !== condition.direction ||
              condition.receivedAt === null && row.receivedAt !== null ||
              condition.sentAt === null && row.sentAt !== null) return false;
          const field = Object.keys(condition.OR[0])[0] as "createdAt" | "sentAt" | "receivedAt";
          const at = row[field];
          const before = condition.OR[0][field].lt;
          return at && (at < before || at.getTime() === before.getTime() && row.id < condition.OR[1].id.lt);
        }),
      ).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id - a.id).slice(0, take)
        .map((row) => ({
          ...row,
          classification: filterLinks(row.classification, select.classification.select.repairLinks),
          postIntakeRouting: filterLinks(row.postIntakeRouting, select.postIntakeRouting.select.repairLinks),
        }));
    },
    findUnique: async ({ where }: any) => where.id === 7 ? message() : null,
    findFirst: async () => state.customerId === 3 && state.inquiryCustomerId === 3 ? { id: 7 } : null,
  };
  const repair = { findMany: async ({ where, take }: any) => state.repairs
    .filter((row) => row.customerId === where.customerId && (!where.watch || row.watch.customerId === where.watch.customerId) &&
      (!where.id || where.id.in.includes(row.id)) &&
      (!where.status?.in || where.status.in.includes(row.status)) &&
      !where.status?.notIn?.includes(row.status))
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || b.id - a.id).slice(0, take) };
  const tx = {
    inquiryMessage, repair,
    $executeRaw: async () => { state.afterLock?.(); },
    inquiryMessagePostIntakeRouting: {
      findUnique: async () => state.routing ? { id: 80, customerId: 3, source: "MANUAL" } : null,
      upsert: async () => { state.writes++; state.routing = true; return { id: 80 }; },
    },
    inquiryMessagePostIntakeRepairLink: { deleteMany: async () => {}, createMany: async ({ data }: any) => {
      state.linked = data.map(({ repairId }: any) => repairId);
    } },
  };
  const db = { inquiryMessage, repair, $transaction: async (fn: any, options?: { isolationLevel: string }) => {
    state.transactionIsolation = options?.isolationLevel;
    return fn(tx);
  } } as any;
  const read = async () => (await pendingAutoRouting(db, { messageId: 7 })).items[0];
  return { state, db, read };
}

function proposal(item: NonNullable<Awaited<ReturnType<ReturnType<typeof fixture>["read"]>>>, repairIds: number[] = []) {
  return { messageId: item.id, customerId: item.customerId, inputFingerprint: item.inputFingerprint,
    repairIds, confidence: "HIGH", evidence: priorText, hasGeneralContent: false,
    hasUnassignedContent: repairIds.length === 0 };
}

test("pending enforces owners and excludes both prior links and legacy MANUAL without links", async () => {
  const { state, read } = fixture();
  assert.ok(await read());
  state.inquiryCustomerId = 4;
  assert.equal(await read(), undefined);
  state.inquiryCustomerId = 3;
  state.inquiryLineUserId = 11;
  assert.equal(await read(), undefined);
  state.inquiryLineUserId = 10;
  state.classificationLinks = [21];
  state.classificationSource = "AI";
  assert.equal(await read(), undefined);
  state.classificationLinks = [];
  state.classificationSource = "MANUAL";
  assert.equal(await read(), undefined);
  state.classificationSource = null;
  state.routing = true;
  assert.equal(await read(), undefined);
});

test("history excludes other owners, mismatched inquiries and future turns and exposes only safe context", async () => {
  const { state, read } = fixture();
  state.repairs.push(repairRow(23, { customerId: 4 }), repairRow(24, { status: "納品済み" }));
  state.history.push(
    historyRow(1, { lineUserId: 11 }),
    historyRow(2, { customerId: 4 }),
    historyRow(3, { inquiryLineUserId: 11 }),
    historyRow(4, { inquiryCustomerId: 4 }),
    historyRow(5, { sentAt: new Date("2026-12-03T00:00:00Z") }),
    historyRow(9, { sentAt: targetAt }),
    historyRow(8, { direction: "INBOUND", receivedAt: priorAt, body: "The two watches", confirmedLineManagerSendOutbox: null,
      classification: { repairLinks: [{ repairId: 22, repairCustomerId: 3 }, { repairId: 23, repairCustomerId: 4 }] },
      postIntakeRouting: { customerId: 4, repairLinks: [{ repairId: 99, repairCustomerId: 3 }] } }),
    historyRow(10, { messageType: "IMAGE", body: "private attachment locator",
      confirmedLineManagerSendOutbox: { ...historyRow(10).confirmedLineManagerSendOutbox, inquiryId: 99 } }),
  );
  const { context } = await read();
  assert.deepEqual(context.candidates.map(({ id }) => id), [22, 21, 24]);
  assert.deepEqual(context.history.map(({ id, repairIds }) => [id, repairIds]), [[6, [21]], [8, [22]], [10, []]]);
  assert.equal(context.history[2].text, null);
  assert.equal(context.candidates[0].model, "Model A");
  assert.deepEqual(context.candidates[0].estimate?.itemNames, ["Crown replacement"]);
  assert.doesNotMatch(JSON.stringify(context), /totalAmount|private|serial/);
});

test("bounded context preserves full target, reserves past repairs and marks partial history", async () => {
  const { state, read } = fixture();
  state.text = "a".repeat(4000);
  state.repairs.push(...Array.from({ length: 26 }, (_, index) => repairRow(100 + index, { workSummary: "w".repeat(401) })));
  state.repairs.push(repairRow(1000, { status: "納品済み" }));
  state.history = Array.from({ length: 25 }, (_, index) => historyRow(100 + index, { body: "a".repeat(799) + "🕐" }));
  const { context } = await read();
  assert.equal(context.text, state.text);
  assert.equal(context.candidates.length, 24);
  assert.equal(context.candidates.at(-1)?.id, 1000);
  assert.equal(context.candidatesTruncated, true);
  assert.equal(context.candidates[0].fieldsTruncated, true);
  assert.equal(context.history.length, 24);
  assert.equal(context.historyTruncated, true);
  assert.equal(context.history[0].textTruncated, true);
  assert.equal(context.history[0].text?.length, 799);
  state.text += "!";
  assert.equal(await read(), undefined);
});

test("numberless follow-up with thanks can select one Repair using prior outbound evidence", async () => {
  const { db, state, read } = fixture();
  const item = await read();
  await applyAutoRouting(db, proposal(item, [21]));
  assert.deepEqual(state.linked, [21]);
  await assert.rejects(applyAutoRouting(db, proposal(item, [21])), AutoRoutingStaleError);
  assert.equal(state.writes, 1);
});

test("multiple Repairs can link with both content flags", async () => {
  const { db, state, read } = fixture();
  state.text = "When can I collect both watches? Can I bring a different watch?";
  await applyAutoRouting(db, { ...proposal(await read(), [21, 22]), evidence: "collect both watches",
    hasGeneralContent: true, hasUnassignedContent: true });
  assert.deepEqual(state.linked, [21, 22]);
});

test("new-watch and uncertain proposals remain unassigned and fabricated quotes fail even without links", async () => {
  for (const [text, confidence, evidence] of [
    ["Can you look at a different watch?", "HIGH", "different watch"],
    ["What about it?", "MEDIUM", ""],
    ["Not sure", "LOW", ""],
  ]) {
    const { db, state, read } = fixture();
    state.text = text;
    const input = { ...proposal(await read()), confidence, evidence };
    await assert.rejects(applyAutoRouting(db, { ...input, evidence: "invented" }), PostIntakeRoutingInputError);
    await applyAutoRouting(db, input);
    assert.deepEqual(state.linked, []);
    assert.equal(state.writes, 1);
  }
});

test("links require HIGH, a verbatim conversation quote and unique candidate IDs", async () => {
  const { db, state, read } = fixture();
  state.repairs.push(repairRow(23, { customerId: 4 }));
  const input = proposal(await read(), [21]);
  for (const patch of [
    { repairIds: [23] }, { repairIds: [21, 21] }, { repairIds: Array.from({ length: 21 }, (_, i) => i + 1) },
    { confidence: "MEDIUM" }, { evidence: "" }, { evidence: " " + priorText }, { evidence: "Crown replacement" },
  ]) {
    await assert.rejects(applyAutoRouting(db, { ...input, ...patch }), PostIntakeRoutingInputError);
  }
  assert.equal(state.writes, 0);
});

test("apply rechecks target, history, Repair details and manual or prior links after locking", async () => {
  const { state, db, read } = fixture();
  const item = await read();
  state.text += "Extra";
  await assert.rejects(applyAutoRouting(db, proposal(item, [21])), AutoRoutingStaleError);
  state.text = targetText;
  for (const change of [
    () => { state.history[0].body = "A different update"; },
    () => { state.history[0].confirmedLineManagerSendOutbox.sourceRepair.id = 22; },
    () => { state.repairs[0].workSummary = "Different work"; },
    () => { state.repairs[0].customerId = 4; },
    () => { state.classificationSource = "MANUAL"; },
    () => { state.classificationSource = "AI"; state.classificationLinks = [21]; },
    () => { state.routing = true; },
  ]) {
    state.afterLock = change;
    await assert.rejects(applyAutoRouting(db, proposal(item, [21])), AutoRoutingStaleError);
    Object.assign(state, { history: [historyRow(6)], repairs: [repairRow(21), repairRow(22)],
      classificationSource: null, classificationLinks: [], routing: false });
  }
  assert.equal(state.writes, 0);
  assert.equal(state.transactionIsolation, "ReadCommitted");
});

test("pending requires explicit bounded selection", async () => {
  const { db } = fixture();
  await assert.rejects(pendingAutoRouting(db, {}), PostIntakeRoutingInputError);
  await assert.rejects(pendingAutoRouting(db, { afterId: 0, messageId: 7 }), PostIntakeRoutingInputError);
  await assert.rejects(pendingAutoRouting(db, { afterId: 0, limit: 31 }), PostIntakeRoutingInputError);
  assert.deepEqual((await pendingAutoRouting(db, { messageId: 999 })).items, []);
});
