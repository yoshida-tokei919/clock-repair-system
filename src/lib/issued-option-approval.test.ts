import assert from "node:assert/strict";
import test from "node:test";
import { approveIssuedOptions, currentIssuedOptionPreview, OptionApprovalConflict, optionApprovalStatusAllowed, sameApprovalChannel } from "./issued-option-approval";
import { selectedOptionTotal } from "./estimate-option-totals";
import { issuedOptionSourceHash, validateOptionSelection } from "./estimate-options";

test("admin accepts independently recorded decisions during estimate review; public remains issued-waiting only", () => {
  assert.equal(optionApprovalStatusAllowed("admin", "見積中"), true);
  assert.equal(optionApprovalStatusAllowed("public", "見積中"), false);
  assert.equal(optionApprovalStatusAllowed("admin", "承認待ち"), true);
  for (const status of ["作業中", "キャンセル", "納品済み"]) assert.equal(optionApprovalStatusAllowed("admin", status), false);
});

test("exact admin retry requires its original channel and customer decision time", () => {
  const decisionAt = new Date("2026-11-30T03:00:00Z");
  const prior = { approvalMethod: "admin-proxy-line", approvedAt: decisionAt };
  assert.equal(sameApprovalChannel(prior, { kind: "admin", source: "line", decisionAt }), true);
  assert.equal(sameApprovalChannel(prior, { kind: "admin", source: "other", decisionAt }), false);
  assert.equal(sameApprovalChannel(prior, { kind: "admin", source: "line", decisionAt: new Date("2026-11-30T03:01:00Z") }), false);
  assert.equal(sameApprovalChannel(prior, { kind: "public" }), false);
  assert.equal(sameApprovalChannel({ ...prior, approvalMethod: "public-share" }, { kind: "public" }), true);
});

test("synthetic two-plan decision computes 34,100 or 22,000 from selected lines", () => {
  const set = { choices: [
    { id: 1, kind: "PLAN", lines: [{ quantity: 1, unitPrice: 12100 }] },
    { id: 2, kind: "PLAN", lines: [] },
  ] };
  const common = [{ quantity: 1, unitPrice: 22000 }];
  const a = validateOptionSelection(set, 1, []);
  const b = validateOptionSelection(set, 2, []);
  assert.equal(selectedOptionTotal(common, a.plan, a.addOns, "INCLUSIVE").grossAmount, 34100);
  assert.equal(selectedOptionTotal(common, b.plan, b.addOns, "INCLUSIVE").grossAmount, 22000);
  assert.throws(() => validateOptionSelection(set, null, []), /プラン/);
});

function transactionFixture() {
  const decisionAt = new Date("2026-11-30T03:00:00Z");
  const commonLine = { id: 10, itemName: "共通作業", type: "labor", unitPrice: 20000, quantity: 1, quantityUnit: null,
    partsMasterId: null, partsMaster: null, sourceAreaSnapshot: null, categoryNameSnapshot: null,
    targetPartNameSnapshot: null, actionNameSnapshot: null, detailLabelSnapshot: null, b2cDisplayNameSnapshot: null,
    gradeNameSnapshot: null, createdAt: new Date("2026-11-28T00:00:00Z") };
  const optionLine = { id: 30, sortOrder: 0, lineType: "LABOR", itemNameSnapshot: "追加作業", displayNameSnapshot: "追加作業",
    notesForCustomerSnapshot: null, workTypeSnapshot: "INTERNAL", categoryNameSnapshot: null, actionNameSnapshot: null,
    targetPartNameSnapshot: null, detailLabelSnapshot: null, partsMasterId: null, pricingRuleId: null,
    repairWorkCategoryId: null, repairWorkActionId: null, targetPartNameId: null, quantity: 1, quantityUnit: null, unitPrice: 11000 };
  const estimate = { id: 40, pricingTaxMode: "EXCLUSIVE", totalAmount: 20000, taxAmount: 2000,
    discountAmount: 0, shipping: 0, technicalFee: 20000, partsTotal: 0, items: [commonLine] };
  const set = { id: 50, title: "二案", notes: null, isActive: true, choices: [
    { id: 51, kind: "PLAN", name: "A", notes: null, recommended: false, sortOrder: 0, lines: [optionLine] },
    { id: 52, kind: "PLAN", name: "B", notes: null, recommended: false, sortOrder: 1, lines: [] },
  ] };
  const repair = { id: 8, publicToken: "repair-token", customerId: 7, estimateDocumentId: 60, inquiryNumber: "SYN-008",
    partnerRef: null, endUserName: null, customerNote: null, status: "見積中", approvalStatus: "pending", approvalDate: null as Date | null,
    partsAllocationLegacy: false, customer: { type: "business", pricingTaxMode: "EXCLUSIVE" }, watch: null,
    estimate, estimateOptionSet: set, estimateOptionApproval: null as Record<string, unknown> | null };
  const document = { id: 60, publicToken: "doc-token", customerId: 7, pricingTaxMode: "EXCLUSIVE", totalAmount: 20000,
    taxAmount: 2000, estimateNumber: "SYN-EST", issuedDate: new Date("2026-11-29T00:00:00Z"),
    customer: { type: "business", name: "Fixture Business", companyName: "Fixture Business", address: "Fixture address" },
    currentPdfFile: null as Record<string, unknown> | null };
  const sourceHash = issuedOptionSourceHash(document, repair as never);
  document.currentPdfFile = { id: 70, estimateDocumentId: 60, version: 1, status: "current", storageKey: "fixture.pdf",
    hash: "pdf-hash", fileSize: 100, optionSourceHashes: { "8": sourceHash } };
  const writes: { kind: string; data: unknown }[] = [];
  let reconciliationCalls = 0;
  const tx = {
    $executeRaw: async () => 1, $queryRaw: async () => [{ id: 8 }],
    repair: {
      findUnique: async ({ where, include }: { where: { id: number }; include?: unknown }) => include ? repair : { estimateDocumentId: repair.estimateDocumentId },
      update: async ({ data }: { data: Record<string, unknown> }) => { writes.push({ kind: "repair", data }); Object.assign(repair, data); },
    },
    estimateDocument: { findUnique: async () => document },
    repairStatusLog: {
      findMany: async () => [], findFirst: async () => null,
      create: async ({ data }: { data: unknown }) => { writes.push({ kind: "statusLog", data }); },
    },
    repairLineItem: {
      findMany: async () => [{ sortOrder: 2 }],
      createMany: async ({ data }: { data: unknown }) => { writes.push({ kind: "repairLines", data }); },
    },
    estimateItem: { createMany: async ({ data }: { data: unknown }) => { writes.push({ kind: "estimateItems", data }); } },
    estimate: { update: async ({ data }: { data: Record<string, unknown> }) => { writes.push({ kind: "estimate", data }); Object.assign(estimate, data); } },
    estimateOptionApproval: { create: async ({ data }: { data: Record<string, unknown> }) => {
      writes.push({ kind: "approval", data }); repair.estimateOptionApproval = data;
    } },
  };
  const db = {
    repair: { findUnique: async ({ where, include }: { where: { publicToken?: string; id?: number }; include?: unknown }) =>
      where.publicToken ? { id: repair.id } : where.id === repair.id && include ? repair : null },
    estimateDocument: { findUnique: async ({ where }: { where: { id?: number } }) => where.id === document.id ? document : null },
    $transaction: async (callback: (transaction: never) => Promise<unknown>) => callback(tx as never),
  };
  const reconcile = async (_tx: unknown, repairId: number, options: unknown) => {
    reconciliationCalls++;
    assert.equal(repairId, 8);
    assert.deepEqual(options, { allowAdvanceFromApproval: true });
    repair.status = "作業待ち";
    return { status: "作業待ち", activeOrderStatuses: [], allRequiredPartsAllocated: true, skippedForLegacy: false };
  };
  const body = { planChoiceId: 51, addOnChoiceIds: [], approverName: "担当者", pdfFileId: 70,
    optionSourceHash: sourceHash, expectedGrossAmount: 34100 };
  const mode = { kind: "admin" as const, repairId: 8, actorId: 42, source: "line" as const, decisionAt };
  return { repair, document, writes, body, mode, decisionAt, sourceHash, deps: { db: db as never, reconcile: reconcile as never },
    getReconciliationCalls: () => reconciliationCalls };
}

test("admin transaction copies selected lines, exact gross, immutable snapshot, decision time and actor audit", async () => {
  const f = transactionFixture();
  assert.deepEqual(await approveIssuedOptions(f.body, f.mode, f.deps), { alreadyApproved: false, grossAmount: 34100, taxAmount: 3100 });
  assert.equal(f.getReconciliationCalls(), 1);
  assert.equal(f.repair.approvalDate?.toISOString(), f.decisionAt.toISOString());
  assert.equal(f.repair.status, "作業待ち");
  const estimateItems = f.writes.find(write => write.kind === "estimateItems")!.data as Record<string, unknown>[];
  const repairLines = f.writes.find(write => write.kind === "repairLines")!.data as Record<string, unknown>[];
  assert.equal(estimateItems.length, 1);
  assert.equal(estimateItems[0].unitPrice, 11000);
  assert.equal(repairLines.length, 1);
  assert.equal(repairLines[0].amount, 11000);
  assert.equal(repairLines[0].sortOrder, 3);
  const estimateWrite = f.writes.find(write => write.kind === "estimate")!.data as Record<string, unknown>;
  assert.equal(estimateWrite.totalAmount, 31000);
  assert.equal(estimateWrite.taxAmount, 3100);
  const approval = f.writes.find(write => write.kind === "approval")!.data as Record<string, unknown>;
  assert.equal(approval.approvalMethod, "admin-proxy-line");
  assert.equal(approval.grossAmount, 34100);
  assert.equal(approval.approvedAt, f.decisionAt);
  assert.deepEqual((approval.lineSnapshot as { selectedLines: { unitPrice: number }[] }).selectedLines.map(line => line.unitPrice), [11000]);
  const audit = f.writes.filter(write => write.kind === "statusLog").at(-1)!.data as Record<string, unknown>;
  assert.equal(audit.changedBy, 42);
  assert.equal(audit.status, `EVENT:APPROVAL_RECORDED:${f.decisionAt.toISOString()}`);
});

test("stale PDF, hash and displayed gross reject before any business writes", async () => {
  for (const variant of ["pdf", "hash", "gross"] as const) {
    const f = transactionFixture();
    if (variant === "pdf") f.document.currentPdfFile!.id = 71;
    if (variant === "hash") f.body.optionSourceHash = "stale";
    if (variant === "gross") f.body.expectedGrossAmount = 22000;
    await assert.rejects(approveIssuedOptions(f.body, f.mode, f.deps), OptionApprovalConflict);
    assert.deepEqual(f.writes, []);
    assert.equal(f.getReconciliationCalls(), 0);
  }
});

test("Admin preview fails closed when stored PDF hash is stale", async () => {
  const f = transactionFixture();
  assert.equal((await currentIssuedOptionPreview(8, f.deps.db)).current, true);
  f.repair.estimate.items[0].unitPrice = 21000;
  const preview = await currentIssuedOptionPreview(8, f.deps.db);
  assert.equal(preview.current, false);
  assert.notEqual(preview.sourceHash, f.sourceHash);
});

test("exact replay is read-only; different plan or gross conflicts", async () => {
  const f = transactionFixture();
  await approveIssuedOptions(f.body, f.mode, f.deps);
  const writeCount = f.writes.length;
  assert.deepEqual(await approveIssuedOptions(f.body, f.mode, f.deps), { alreadyApproved: true, grossAmount: 34100, taxAmount: 3100 });
  assert.equal(f.writes.length, writeCount);
  assert.equal(f.getReconciliationCalls(), 1);
  await assert.rejects(approveIssuedOptions({ ...f.body, planChoiceId: 52, expectedGrossAmount: 22000 }, f.mode, f.deps), OptionApprovalConflict);
  await assert.rejects(approveIssuedOptions({ ...f.body, expectedGrossAmount: 22000 }, f.mode, f.deps), OptionApprovalConflict);
  assert.equal(f.writes.length, writeCount);
});

test("public token cannot approve while repair is still in estimate review", async () => {
  const f = transactionFixture();
  await assert.rejects(approveIssuedOptions(f.body, { kind: "public", token: "repair-token" }, f.deps), OptionApprovalConflict);
  assert.deepEqual(f.writes, []);
});
