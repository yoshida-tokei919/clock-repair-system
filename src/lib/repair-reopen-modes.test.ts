import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { issuedOptionSourceHash } from "./estimate-options";
import { calculateTaxableAmounts } from "./pricing-tax";
import { encodeReopenEvent, REOPEN_EVENT_PREFIX } from "./repair-reopen-event";
import { reopenReturnedRepair } from "./repair-reopen";
import { assertFreshReopenEstimate, isEstimateDocumentArchived, isEstimateDocumentRetained, isRepairEstimateDocumentArchived, parseReopenEvent } from "./repair-reopen-approval";
import { capturePreReturnEstimate, loadBoundReturnSnapshot, RETURN_BINDING_PREFIX, RETURN_SNAPSHOT_PREFIX } from "./repair-return-snapshot";

function setup() {
  const createdAt = new Date("2026-11-01T00:00:00Z");
  const generatedAt = new Date("2026-11-02T00:00:00Z");
  const item = { id: 12, estimateId: 8, itemName: "修理", type: "labor", quantity: 1, quantityUnit: null,
    unitPrice: 10000, partsMasterId: null, sourceAreaSnapshot: null, categoryNameSnapshot: null,
    targetPartNameSnapshot: null, actionNameSnapshot: null, detailLabelSnapshot: null,
    b2cDisplayNameSnapshot: null, gradeNameSnapshot: null, orderStatus: "pending", orderedAt: null,
    createdAt, partsMaster: null };
  const line = { id: 13, repairId: 7, lineType: "LABOR", itemNameSnapshot: "修理", quantity: 1,
    quantityUnit: null, unitPrice: 10000, amount: 10000, partsMasterId: null, pricingRuleId: null,
    repairWorkCategoryId: null, repairWorkActionId: null, targetPartNameId: null, relatedWorkLineItemId: null,
    categoryNameSnapshot: null, targetPartNameSnapshot: null, actionNameSnapshot: null, detailLabelSnapshot: null,
    estimateDisplayNameSnapshot: "修理", b2bDisplayNameSnapshot: "修理", b2cDisplayNameSnapshot: "修理",
    gradeNameSnapshot: null, notesForCustomerSnapshot: null, internalMemo: null, customerMemo: null, publicMemo: null,
    showPriceB2b: true, showPriceB2c: true, sortOrder: 0, createdAt, updatedAt: createdAt };
  const estimate = { id: 8, pricingTaxMode: "EXCLUSIVE", technicalFee: 10000, partsTotal: 0, mechanicCost: 0,
    discountAmount: 0, shipping: 0, taxAmount: 1000, totalAmount: 10000, items: [item] };
  const document: any = { id: 3, customerId: 4, pricingTaxMode: "EXCLUSIVE", totalAmount: 10000,
    taxAmount: 1000, estimateNumber: "TE-003", issuedDate: generatedAt,
    customer: { type: "individual", name: "顧客", companyName: null, address: null }, repairs: [{ id: 7 }] };
  const projection: any = { id: 7, customerId: 4, customer: {}, watch: null, estimate, estimateOptionSet: null,
    estimateOptionApproval: null, repairLineItems: [line], estimateDocument: document };
  const sourceHash = issuedOptionSourceHash(document, projection);
  const pdfHash = "a".repeat(64);
  const pdf = { id: 9, estimateDocumentId: 3, status: "current", storageKey: "pdf", hash: pdfHash,
    fileSize: 100, version: 1, generatedAt, optionSourceHashes: { "7": sourceHash } };
  document.currentPdfFile = pdf;
  const snapshot = { repairId: 7, documentId: 3, pdfId: 9, pdfHash, pdfStorageKey: "pdf",
    pdfFileSize: 100, pdfVersion: 1, sourceHash,
    estimate: { id: 8, pricingTaxMode: "EXCLUSIVE", technicalFee: 10000, partsTotal: 0, mechanicCost: 0,
      discountAmount: 0, shipping: 0, taxAmount: 1000, totalAmount: 10000 },
    items: [{ ...item, partsMaster: undefined, estimateId: undefined }], lines: [{ ...line, repairId: undefined }] };
  const body = Buffer.from(JSON.stringify(snapshot)).toString("base64url");
  const snapshotStatus = `${RETURN_SNAPSHOT_PREFIX}${createHash("sha256").update(body).digest("hex")}:${body}`;
  const current: any = { status: "キャンセル返却", customerId: 4, invoiceId: null, deliveryNoteId: null,
    estimateDocumentId: 3, estimate: { ...estimate, items: [{ itemName: "キャンセルによる返却", type: "labor", quantity: 1,
      unitPrice: 0, partsMasterId: null }] }, repairLineItems: [{ itemNameSnapshot: "キャンセルによる返却",
      lineType: "LABOR", quantity: 1, unitPrice: 0, partsMasterId: null, pricingRuleId: null,
      repairWorkCategoryId: null, repairWorkActionId: null, targetPartNameId: null }] };
  Object.assign(current.estimate, { technicalFee: 0, taxAmount: 0, totalAmount: 0 });
  const calls: string[] = [];
  let capturedItems: any[] = [];
  let binding = `${RETURN_BINDING_PREFIX}20:10`;
  let storedSnapshotStatus = snapshotStatus;
  const tx: any = {
    $queryRaw: async () => [{ id: 7 }],
    repair: { findUnique: async ({ include }: any) => include ? projection : current,
      update: async ({ data }: any) => { calls.push("repair"); Object.assign(current, data); Object.assign(projection, data); } },
    estimate: { update: async ({ data }: any) => { calls.push("estimate"); Object.assign(projection.estimate, data); } },
    estimateItem: { deleteMany: async () => { calls.push("delete-items"); projection.estimate.items = []; },
      createMany: async ({ data }: any) => { calls.push("create-items"); capturedItems = data; projection.estimate.items = data.map((row: any) => ({ ...row, partsMaster: null })); } },
    repairLineItem: { deleteMany: async () => { calls.push("delete-lines"); }, createMany: async () => { calls.push("create-lines"); } },
    estimateDocument: { findUnique: async () => document, findFirst: async () => ({ id: 3 }) },
    shipmentRepair: { findFirst: async () => null }, payment: { findFirst: async () => null },
    invoiceRepairSnapshot: { findFirst: async () => null },
    orderRequest: { findFirst: async () => null, updateMany: async () => ({ count: 0 }) },
    repairPartAllocation: { findFirst: async () => null }, lineManagerSendOutbox: { findFirst: async () => null },
    estimateOptionApproval: { findUnique: async () => null }, estimateOptionSet: { findFirst: async () => null },
    repairStatusLog: { findFirst: async ({ where }: any) => {
      if (typeof where.status === "object" && where.status?.startsWith === REOPEN_EVENT_PREFIX) {
        const status = calls.find(value => value.startsWith(REOPEN_EVENT_PREFIX));
        return status ? { status, changedAt: new Date("2026-11-03T00:00:00Z") } : null;
      }
      return where.status === "キャンセル返却" || where.status === "修理不可返却" ||
        (typeof where.status === "object" && Array.isArray(where.status?.in)) ? { id: 20 } : null;
    },
      findMany: async ({ where }: any) => where.status?.startsWith === RETURN_BINDING_PREFIX ? [{ status: binding }] : [],
      findUnique: async ({ where }: any) => where.id === 10
        ? { id: 10, repairId: 7, status: storedSnapshotStatus } : null,
      create: async ({ data }: any) => { calls.push(data.status);
        if (data.status.startsWith(RETURN_SNAPSHOT_PREFIX)) { storedSnapshotStatus = data.status; return { id: 10 }; }
        return { id: 30 }; } },
  };
  return { tx, current, projection, document, pdf, snapshot, snapshotStatus, calls, capturedItems: () => capturedItems,
    setBinding: (value: string) => { binding = value; } };
}

test("status log fixture distinguishes literal returns from absent reopen events", async () => {
  const f = setup();
  assert.deepEqual(await f.tx.repairStatusLog.findFirst({ where: { status: "キャンセル返却" } }), { id: 20 });
  assert.equal(await f.tx.repairStatusLog.findFirst({ where: { status: { startsWith: REOPEN_EVENT_PREFIX } } }), null);
});

test("browser-safe reopen codec preserves Japanese reason and legacy history", () => {
  const status = encodeReopenEvent({ boundary: 3, oldDocumentId: 3, charge: 0, shipping: 0, tax: 0,
    total: 0, taxMode: "EXCLUSIVE", mode: "issued", returnLogId: 20, reason: "お客様が再依頼" });
  assert.equal(parseReopenEvent(status)?.reason, "お客様が再依頼");
  assert.equal(parseReopenEvent("EVENT:REOPENED:3")?.boundary, 3);
  assert.equal(parseReopenEvent("EVENT:REOPENED:v2:3:3:0:0:0:0:E")?.oldDocumentId, 3);
  assert.equal(parseReopenEvent("EVENT:REOPENED:v3:3:3:0:0:0:0:E:blank:5YaN6ZaL")?.mode, "blank");
});

test("issued PDF remains immutable while draft PDF is archived for publication", async () => {
  const issued = encodeReopenEvent({ boundary: 3, oldDocumentId: 3, charge: 0, shipping: 0, tax: 0,
    total: 0, taxMode: "EXCLUSIVE", mode: "issued", returnLogId: 20, reason: "再開" });
  const draft = encodeReopenEvent({ boundary: 3, oldDocumentId: 3, charge: 0, shipping: 0, tax: 0,
    total: 0, taxMode: "EXCLUSIVE", mode: "draft", returnLogId: 20, reason: "修正" });
  const db: any = { repairStatusLog: { findMany: async () => [{ status: issued }] } };
  assert.equal(await isEstimateDocumentArchived(db, 3), false);
  assert.equal(await isEstimateDocumentRetained(db, 3), true);
  db.repairStatusLog.findMany = async () => [{ status: draft }];
  assert.equal(await isEstimateDocumentArchived(db, 3), true);
  assert.equal(await isRepairEstimateDocumentArchived(db, 7, 3), true);
  db.repairStatusLog.findMany = async ({ where }: any) => where.repairId === 7 ? [{ status: draft }] : [];
  assert.equal(await isRepairEstimateDocumentArchived(db, 8, 3), false);
});

test("actual capture binds to the return and restores exact scalar rows", async () => {
  const f = setup();
  f.projection.estimate.items[0].orderedAt = new Date("2026-11-01T12:00:00Z");
  assert.equal(await capturePreReturnEstimate(f.tx, 7), 10);
  const saved = await loadBoundReturnSnapshot(f.tx, 7, 20);
  assert.equal(saved?.documentId, 3);
  assert.equal((saved?.items as any[])[0].orderedAt, "2026-11-01T12:00:00.000Z");
  assert.equal((saved?.lines as any[])[0].updatedAt, "2026-11-01T00:00:00.000Z");
  await reopenReturnedRepair(f.tx, 7, 42, { mode: "draft", reason: "再見積" });
  assert.equal(f.capturedItems()[0].id, 12);
  assert.equal(f.capturedItems()[0].orderedAt.toISOString(), "2026-11-01T12:00:00.000Z");
  assert.equal(f.capturedItems()[0].createdAt.toISOString(), "2026-11-01T00:00:00.000Z");
});

test("inclusive capture keeps net, tax, and gross distinct", async () => {
  const f = setup();
  const amounts = calculateTaxableAmounts(11000, "INCLUSIVE");
  Object.assign(f.projection.estimate, { pricingTaxMode: "INCLUSIVE", technicalFee: 11000,
    totalAmount: amounts.totalAmount, taxAmount: amounts.taxAmount });
  Object.assign(f.document, { pricingTaxMode: "INCLUSIVE", totalAmount: amounts.totalAmount, taxAmount: amounts.taxAmount });
  f.projection.estimate.items[0].unitPrice = 11000;
  f.projection.repairLineItems[0].unitPrice = 11000;
  f.projection.repairLineItems[0].amount = 11000;
  f.document.currentPdfFile.optionSourceHashes["7"] = issuedOptionSourceHash(f.document, f.projection);
  assert.equal(amounts.totalAmount, 10000);
  assert.equal(amounts.grossAmount, 11000);
  assert.equal(await capturePreReturnEstimate(f.tx, 7), 10);
  const saved = await loadBoundReturnSnapshot(f.tx, 7, 20);
  assert.equal((saved?.estimate as any)?.totalAmount, 10000);
});

test("issued restoration keeps exact IDs, amounts, tax and PDF for approval", async () => {
  const f = setup();
  await reopenReturnedRepair(f.tx, 7, 42, { mode: "issued", reason: "誤取消" });
  assert.equal(f.current.status, "承認待ち");
  assert.equal(f.projection.estimate.totalAmount, 10000);
  assert.equal(f.projection.estimate.taxAmount, 1000);
  assert.equal(calculateTaxableAmounts(f.projection.estimate.totalAmount, "EXCLUSIVE").grossAmount, 11000);
  assert.equal(f.capturedItems()[0].id, 12);
  assert.equal(f.document.currentPdfFile, f.pdf);
  assert.equal(parseReopenEvent(f.calls.find(value => value.startsWith("EVENT:REOPENED:"))!)?.returnLogId, 20);
  await assert.doesNotReject(() => assertFreshReopenEstimate(f.tx, 7, { estimateDocumentId: 3,
    estimate: { items: f.projection.estimate.items } }));
  f.pdf.hash = "replaced";
  await assert.rejects(() => assertFreshReopenEstimate(f.tx, 7, { estimateDocumentId: 3,
    estimate: { items: f.projection.estimate.items } }), /一致しません/);
});

test("draft restoration keeps lines but requires a newly issued PDF", async () => {
  const f = setup();
  await reopenReturnedRepair(f.tx, 7, 42, { mode: "draft", reason: "内容を修正" });
  assert.equal(f.current.status, "見積中");
  assert.equal(f.capturedItems()[0].id, 12);
  await assert.rejects(() => assertFreshReopenEstimate(f.tx, 7, { estimateDocumentId: 3,
    estimate: { items: f.projection.estimate.items } }), /新しい見積書/);
});

test("blank remains available; missing or stale bound capture never restores", async () => {
  const f = setup();
  f.setBinding(`${RETURN_BINDING_PREFIX}20:0`);
  await assert.rejects(() => reopenReturnedRepair(f.tx, 7, 42, { mode: "issued", reason: "再開" }), /復元可能/);
  assert.deepEqual(f.calls, []);
  await reopenReturnedRepair(f.tx, 7, 42, { mode: "blank", reason: "手動で再入力" });
  assert.equal(f.current.status, "見積中");
  assert.equal(f.projection.estimate.totalAmount, 0);
  assert.equal(f.capturedItems().length, 0);
});

test("capture only accepts the actual issued PDF and latest return binding", async () => {
  const f = setup();
  assert.equal(await capturePreReturnEstimate(f.tx, 7), 10);
  f.pdf.optionSourceHashes["7"] = "stale";
  assert.equal(await capturePreReturnEstimate(f.tx, 7), null);
  f.setBinding(`${RETURN_BINDING_PREFIX}20:0`);
  assert.equal(await loadBoundReturnSnapshot(f.tx, 7, 20), null);
  f.tx.repairStatusLog.findFirst = async () => ({ id: 40 });
  f.setBinding(`${RETURN_BINDING_PREFIX}20:10`);
  assert.equal(await loadBoundReturnSnapshot(f.tx, 7, 40), null);
  f.setBinding(`${RETURN_BINDING_PREFIX}40:0`);
  assert.equal(await loadBoundReturnSnapshot(f.tx, 7, 40), null);
});

test("issued restoration may approve a new document only after its fresh publication", async () => {
  const f = setup();
  await reopenReturnedRepair(f.tx, 7, 42, { mode: "issued", reason: "再見積" });
  f.current.estimateDocumentId = 4;
  f.document.id = 4;
  f.document.currentPdfFile = { ...f.pdf, id: 11, estimateDocumentId: 4,
    generatedAt: new Date("2026-11-04T00:00:00Z") };
  f.document.currentPdfFile.optionSourceHashes = { "7": issuedOptionSourceHash(f.document, f.projection) };
  await assert.doesNotReject(() => assertFreshReopenEstimate(f.tx, 7, { estimateDocumentId: 4,
    estimate: { items: f.projection.estimate.items } }));
  f.document.currentPdfFile.optionSourceHashes = { "7": "stale" };
  await assert.rejects(() => assertFreshReopenEstimate(f.tx, 7, { estimateDocumentId: 4,
    estimate: { items: f.projection.estimate.items } }), /一致しません/);
});

test("a prior draft or blank cycle blocks old document capture and both restore modes", async () => {
  for (const mode of ["draft", "blank"] as const) {
    const f = setup();
    const archive = encodeReopenEvent({ boundary: 3, oldDocumentId: 3, charge: 0, shipping: 0, tax: 0,
      total: 0, taxMode: "EXCLUSIVE", mode, returnLogId: 19, reason: "以前の再開" });
    const findMany = f.tx.repairStatusLog.findMany;
    f.tx.repairStatusLog.findMany = async (args: any) =>
      args.where.status?.startsWith === "EVENT:REOPENED:" ? [{ status: archive }] : findMany(args);
    assert.equal(await capturePreReturnEstimate(f.tx, 7), null);
    for (const restoreMode of ["issued", "draft"] as const) {
      await assert.rejects(() => reopenReturnedRepair(f.tx, 7, 42,
        { mode: restoreMode, reason: "再開" }), /履歴です/);
    }
    assert.equal(f.calls.length, 0);
    f.calls.push(encodeReopenEvent({ boundary: 3, oldDocumentId: 3, charge: 0, shipping: 0,
      tax: 0, total: 0, taxMode: "EXCLUSIVE", mode: "issued", returnLogId: 20, reason: "再開" }));
    await assert.rejects(() => assertFreshReopenEstimate(f.tx, 7, { estimateDocumentId: 3,
      estimate: { items: f.projection.estimate.items } }), /履歴です/);
  }
});

test("fresh option-only estimate needs active valid lines and a matching PDF", async () => {
  const f = setup();
  await reopenReturnedRepair(f.tx, 7, 42, { mode: "blank", reason: "再見積" });
  f.current.estimateDocumentId = 4;
  f.document.id = 4;
  f.document.totalAmount = 0;
  f.document.taxAmount = 0;
  f.projection.estimate.items = [];
  f.projection.estimate.totalAmount = 0;
  f.projection.estimate.taxAmount = 0;
  f.projection.estimate.technicalFee = 0;
  f.projection.estimateOptionSet = { id: 2, title: "案", notes: null, isActive: true, choices: [
    { id: 5, kind: "ADD_ON", name: "作業", notes: null, recommended: false, sortOrder: 0, lines: [
      { id: 6, sortOrder: 0, lineType: "LABOR", itemNameSnapshot: "追加作業", quantity: 1,
        unitPrice: 1000, quantityUnit: null },
    ] },
  ] };
  f.document.currentPdfFile = { ...f.pdf, id: 11, estimateDocumentId: 4,
    generatedAt: new Date("2026-11-04T00:00:00Z") };
  f.document.currentPdfFile.optionSourceHashes = { "7": issuedOptionSourceHash(f.document, f.projection) };
  const input = { estimateDocumentId: 4, estimate: { items: [] } };
  await assert.doesNotReject(() => assertFreshReopenEstimate(f.tx, 7, input, { allowEmptyCommonLines: true }));
  await assert.rejects(() => assertFreshReopenEstimate(f.tx, 7, input), /見積明細/);
  f.projection.estimateOptionSet.isActive = false;
  f.document.currentPdfFile.optionSourceHashes = { "7": issuedOptionSourceHash(f.document, f.projection) };
  await assert.rejects(() => assertFreshReopenEstimate(f.tx, 7, input, { allowEmptyCommonLines: true }), /一致しません/);
  f.projection.estimateOptionSet.isActive = true;
  f.projection.estimateOptionSet.choices[0].lines[0].itemNameSnapshot = "キャンセルによる返却";
  f.document.currentPdfFile.optionSourceHashes = { "7": issuedOptionSourceHash(f.document, f.projection) };
  await assert.rejects(() => assertFreshReopenEstimate(f.tx, 7, input, { allowEmptyCommonLines: true }), /一致しません/);
});

test("invalid mode or reason and unsupported option/group restoration do not mutate", async () => {
  for (const input of [{ mode: "other", reason: "x" }, { mode: "draft", reason: "" }] as any[]) {
    const f = setup();
    await assert.rejects(() => reopenReturnedRepair(f.tx, 7, 42, input), /再開方法と理由/);
    assert.deepEqual(f.calls, []);
  }
  const option = setup();
  option.tx.estimateOptionSet.findFirst = async () => ({ id: 1 });
  await assert.rejects(() => reopenReturnedRepair(option.tx, 7, 42, { mode: "issued", reason: "再開" }), /選択肢付き/);
  assert.deepEqual(option.calls, []);
  const group = setup();
  group.document.repairs.push({ id: 8 });
  group.tx.estimateDocument.findUnique = async ({ select }: any) => select
    ? { ...group.document, repairs: [{ id: 7 }] } : group.document;
  await assert.rejects(() => reopenReturnedRepair(group.tx, 7, 42, { mode: "draft", reason: "再開" }), /保存済み見積PDF/);
  assert.deepEqual(group.calls, []);
});
