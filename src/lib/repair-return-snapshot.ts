import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { isIssuedOptionPdfCurrent, issuedOptionSourceHash } from "@/lib/estimate-options";
import { calculateTaxableAmounts, sumCustomerLines } from "@/lib/pricing-tax";
import { isRepairEstimateDocumentArchived } from "@/lib/repair-reopen-archive";

export const RETURN_SNAPSHOT_PREFIX = "EVENT:PRE_RETURN_ESTIMATE:v1:";
export const RETURN_BINDING_PREFIX = "EVENT:RETURN_ESTIMATE_BIND:v1:";

/** Only a current, single-repair issued PDF can authenticate the pre-return lines. */
export async function capturePreReturnEstimate(tx: Prisma.TransactionClient, repairId: number) {
  const repair = await tx.repair.findUnique({ where: { id: repairId }, include: {
    customer: true, watch: { include: { brand: true, model: true, reference: true, caseReference: true } },
    estimate: { include: { items: { orderBy: { id: "asc" }, include: { partsMaster: { select: { grade: true, notes2: true } } } } } },
    repairLineItems: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] },
    estimateOptionSet: { include: { choices: { include: { lines: true } } } },
    estimateOptionApproval: { select: { id: true } },
    estimateDocument: { include: { customer: true, repairs: { select: { id: true } }, currentPdfFile: true } },
  } });
  const document = repair?.estimateDocument;
  const estimate = repair?.estimate;
  const pdf = document?.currentPdfFile;
  if (document && await isRepairEstimateDocumentArchived(tx, repairId, document.id)) return null;
  let lineSum: number | null = null;
  let laborSum: number | null = null;
  let partSum: number | null = null;
  try { if (estimate) {
    lineSum = sumCustomerLines(estimate.items);
    laborSum = sumCustomerLines(estimate.items.filter(item => item.type === "labor"));
    partSum = sumCustomerLines(estimate.items.filter(item => item.type === "part"));
  } } catch { return null; }
  let totals: ReturnType<typeof calculateTaxableAmounts> | null = null;
  try {
    if (lineSum !== null && (estimate?.pricingTaxMode === "INCLUSIVE" || estimate?.pricingTaxMode === "EXCLUSIVE"))
      totals = calculateTaxableAmounts(lineSum, estimate.pricingTaxMode);
  } catch { return null; }
  if (!repair || !document || !estimate || !pdf || document.repairs.length !== 1 || document.repairs[0].id !== repairId ||
      repair.estimateOptionSet || repair.estimateOptionApproval || !estimate.items.length ||
      estimate.items.some(item => ["修理不可による返却", "キャンセルによる返却", "返送料"].includes(item.itemName)) ||
      repair.customerId !== document.customerId || estimate.pricingTaxMode !== document.pricingTaxMode ||
      estimate.totalAmount !== document.totalAmount || estimate.taxAmount !== document.taxAmount ||
      lineSum !== document.totalAmount + (document.pricingTaxMode === "INCLUSIVE" ? document.taxAmount : 0) ||
      !totals || totals.totalAmount !== estimate.totalAmount || totals.taxAmount !== estimate.taxAmount ||
      estimate.technicalFee !== laborSum || estimate.partsTotal !== partSum ||
      estimate.items.length !== repair.repairLineItems.length ||
      estimate.items.some(item => item.createdAt > pdf.generatedAt) ||
      estimate.items.some((item, i) => !item.itemName.trim() || item.quantity < 1 || item.unitPrice < 0 ||
        item.itemName !== repair.repairLineItems[i].itemNameSnapshot || item.quantity !== repair.repairLineItems[i].quantity ||
        item.unitPrice !== repair.repairLineItems[i].unitPrice || item.partsMasterId !== repair.repairLineItems[i].partsMasterId ||
        (item.type === "labor" ? "LABOR" : item.type === "part" ? "PART" : null) !== repair.repairLineItems[i].lineType ||
        (item.quantityUnit ?? null) !== (repair.repairLineItems[i].quantityUnit ?? null) ||
        item.categoryNameSnapshot !== repair.repairLineItems[i].categoryNameSnapshot ||
        item.targetPartNameSnapshot !== repair.repairLineItems[i].targetPartNameSnapshot ||
        item.actionNameSnapshot !== repair.repairLineItems[i].actionNameSnapshot ||
        item.detailLabelSnapshot !== repair.repairLineItems[i].detailLabelSnapshot) ||
      repair.repairLineItems.some(line => line.relatedWorkLineItemId != null || line.updatedAt > pdf.generatedAt ||
        line.amount !== line.quantity * line.unitPrice)) return null;
  const sourceHash = issuedOptionSourceHash(document, repair);
  if (!isIssuedOptionPdfCurrent(pdf, document.id, repairId, pdf.id, sourceHash)) return null;
  const snapshot = {
    repairId, documentId: document.id, pdfId: pdf.id, pdfHash: pdf.hash,
    pdfStorageKey: pdf.storageKey, pdfFileSize: pdf.fileSize, pdfVersion: pdf.version, sourceHash,
    estimate: { id: estimate.id, technicalFee: estimate.technicalFee, partsTotal: estimate.partsTotal,
      mechanicCost: estimate.mechanicCost, discountAmount: estimate.discountAmount, shipping: estimate.shipping,
      taxAmount: estimate.taxAmount, totalAmount: estimate.totalAmount, pricingTaxMode: estimate.pricingTaxMode },
    items: estimate.items.map(({ partsMaster: _master, estimateId: _estimateId, ...item }) => item),
    lines: repair.repairLineItems.map(({ repairId: _repairId, ...line }) => line),
  };
  const body = Buffer.from(JSON.stringify(snapshot)).toString("base64url");
  const digest = createHash("sha256").update(body).digest("hex");
  const status = `${RETURN_SNAPSHOT_PREFIX}${digest}:${body}`;
  if (!parsePreReturnEstimate(status, repairId)) return null;
  const record = await tx.repairStatusLog.create({ data: { repairId, status, changedBy: null } });
  return record.id;
}

export function parseReturnBinding(status: string): { returnLogId: number; snapshotLogId: number | null } | null {
  const match = /^EVENT:RETURN_ESTIMATE_BIND:v1:([1-9]\d*):(0|[1-9]\d*)$/.exec(status);
  if (!match) return null;
  const returnLogId = Number(match[1]);
  const snapshotLogId = Number(match[2]);
  return Number.isSafeInteger(returnLogId) && Number.isSafeInteger(snapshotLogId) ? { returnLogId, snapshotLogId: snapshotLogId || null } : null;
}

export async function loadBoundReturnSnapshot(tx: Prisma.TransactionClient, repairId: number, returnLogId: number) {
  const latestReturn = await tx.repairStatusLog.findFirst({ where: { repairId,
    status: { in: ["修理不可返却", "キャンセル返却"] } }, orderBy: { id: "desc" }, select: { id: true } });
  if (!latestReturn || latestReturn.id !== returnLogId) return null;
  const bindings = await tx.repairStatusLog.findMany({ where: { repairId, status: { startsWith: RETURN_BINDING_PREFIX } },
    orderBy: { id: "desc" }, take: 1, select: { status: true } });
  const binding = bindings.length === 1 ? parseReturnBinding(bindings[0].status) : null;
  if (!binding || binding.returnLogId !== returnLogId || !binding.snapshotLogId) return null;
  const record = await tx.repairStatusLog.findUnique({ where: { id: binding.snapshotLogId },
    select: { id: true, repairId: true, status: true } });
  if (!record || record.repairId !== repairId || record.id >= returnLogId) return null;
  return parsePreReturnEstimate(record.status, repairId);
}

export function parsePreReturnEstimate(status: string, repairId: number): Record<string, unknown> | null {
  if (!status.startsWith(RETURN_SNAPSHOT_PREFIX)) return null;
  const match = /^([a-f0-9]{64}):([A-Za-z0-9_-]+)$/.exec(status.slice(RETURN_SNAPSHOT_PREFIX.length));
  if (!match || createHash("sha256").update(match[2]).digest("hex") !== match[1]) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(match[2], "base64url").toString("utf8"));
    if (!value || typeof value !== "object" || (value as { repairId?: unknown }).repairId !== repairId) return null;
    const snapshot = value as Record<string, unknown>;
    const estimate = snapshot.estimate as Record<string, unknown> | null;
    const items = snapshot.items;
    const lines = snapshot.lines;
    const positiveId = (id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0;
    const yen = (amount: unknown) => typeof amount === "number" && Number.isSafeInteger(amount) && amount >= 0;
    if (!positiveId(snapshot.documentId) || !positiveId(snapshot.pdfId) ||
        typeof snapshot.pdfHash !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.pdfHash) ||
        typeof snapshot.pdfStorageKey !== "string" || !snapshot.pdfStorageKey ||
        !positiveId(snapshot.pdfFileSize) || !positiveId(snapshot.pdfVersion) ||
        typeof snapshot.sourceHash !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.sourceHash) ||
        !estimate || !positiveId(estimate.id) ||
        !["technicalFee", "partsTotal", "mechanicCost", "discountAmount", "shipping", "taxAmount", "totalAmount"].every(key => yen(estimate[key])) ||
        !["INCLUSIVE", "EXCLUSIVE"].includes(String(estimate.pricingTaxMode)) ||
        !Array.isArray(items) || !items.length || items.length > 200 || !Array.isArray(lines) || lines.length !== items.length) return null;
    const itemIds = new Set<number>();
    const lineIds = new Set<number>();
    const itemFields = ["id", "itemName", "type", "quantity", "quantityUnit", "unitPrice", "partsMasterId",
      "sourceAreaSnapshot", "categoryNameSnapshot", "targetPartNameSnapshot", "actionNameSnapshot",
      "detailLabelSnapshot", "b2cDisplayNameSnapshot", "gradeNameSnapshot", "orderStatus", "orderedAt", "createdAt"];
    const lineFields = ["id", "lineType", "partsMasterId", "pricingRuleId", "repairWorkCategoryId",
      "repairWorkActionId", "targetPartNameId", "relatedWorkLineItemId", "itemNameSnapshot",
      "estimateDisplayNameSnapshot", "b2bDisplayNameSnapshot", "b2cDisplayNameSnapshot", "gradeNameSnapshot",
      "notesForCustomerSnapshot", "detailLabelSnapshot", "categoryNameSnapshot", "targetPartNameSnapshot",
      "actionNameSnapshot", "quantity", "quantityUnit", "unitPrice", "amount", "showPriceB2b", "showPriceB2c",
      "sortOrder", "internalMemo", "customerMemo", "publicMemo", "createdAt", "updatedAt"];
    for (let i = 0; i < items.length; i++) {
      const item = items[i] as Record<string, unknown>;
      const line = lines[i] as Record<string, unknown>;
      if (!item || !line || !itemFields.every(key => Object.hasOwn(item, key)) ||
          !lineFields.every(key => Object.hasOwn(line, key)) ||
          !positiveId(item.id) || !positiveId(line.id) || itemIds.has(item.id as number) ||
          lineIds.has(line.id as number) || typeof item.itemName !== "string" || !item.itemName.trim() ||
          item.itemName !== line.itemNameSnapshot || !positiveId(item.quantity) || !positiveId(line.quantity) ||
          item.quantity !== line.quantity || !yen(item.unitPrice) || item.unitPrice !== line.unitPrice ||
          !yen(line.amount) || line.amount !== Number(line.quantity) * Number(line.unitPrice) ||
          !["labor", "part"].includes(String(item.type)) ||
          (item.type === "labor" ? "LABOR" : "PART") !== line.lineType ||
          item.partsMasterId !== line.partsMasterId ||
          item.relatedWorkLineItemId != null || line.relatedWorkLineItemId != null ||
          (item.quantityUnit ?? null) !== (line.quantityUnit ?? null) ||
          item.categoryNameSnapshot !== line.categoryNameSnapshot ||
          item.targetPartNameSnapshot !== line.targetPartNameSnapshot ||
          item.actionNameSnapshot !== line.actionNameSnapshot ||
          item.detailLabelSnapshot !== line.detailLabelSnapshot ||
          typeof item.createdAt !== "string" || !Number.isFinite(Date.parse(item.createdAt)) ||
          typeof line.createdAt !== "string" || !Number.isFinite(Date.parse(line.createdAt)) ||
          typeof line.updatedAt !== "string" || !Number.isFinite(Date.parse(line.updatedAt))) return null;
      if (typeof line.showPriceB2b !== "boolean" || typeof line.showPriceB2c !== "boolean" ||
          !Number.isSafeInteger(line.sortOrder) || Number(line.sortOrder) < 0 ||
          (item.orderedAt !== null && (typeof item.orderedAt !== "string" || !Number.isFinite(Date.parse(item.orderedAt))))) return null;
      for (const id of [item.partsMasterId, line.pricingRuleId, line.repairWorkCategoryId, line.repairWorkActionId]) {
        if (id != null && !positiveId(id)) return null;
      }
      if (line.targetPartNameId != null && (typeof line.targetPartNameId !== "string" || !line.targetPartNameId)) return null;
      itemIds.add(item.id as number); lineIds.add(line.id as number);
    }
    let sum: number;
    try { sum = sumCustomerLines(items as { unitPrice: number; quantity: number }[]); } catch { return null; }
    const totals = calculateTaxableAmounts(sum, estimate.pricingTaxMode as "INCLUSIVE" | "EXCLUSIVE");
    if (totals.totalAmount !== estimate.totalAmount || totals.taxAmount !== estimate.taxAmount ||
        sumCustomerLines(items.filter(item => item.type === "labor") as { unitPrice: number; quantity: number }[]) !== estimate.technicalFee ||
        sumCustomerLines(items.filter(item => item.type === "part") as { unitPrice: number; quantity: number }[]) !== estimate.partsTotal) return null;
    return snapshot;
  } catch { return null; }
}

export async function issuedRepairMatchesSnapshot(tx: Prisma.TransactionClient, repairId: number, snapshot?: Record<string, unknown>, allowEmptyCommonLines = false) {
  const repair = await tx.repair.findUnique({ where: { id: repairId }, include: {
    watch: { include: { brand: true, model: true, reference: true, caseReference: true } },
    estimate: { include: { items: { orderBy: { id: "asc" }, include: { partsMaster: { select: { grade: true, notes2: true } } } } } },
    estimateOptionSet: { include: { choices: { include: { lines: true } } } },
    estimateDocument: { include: { customer: true, repairs: { select: { id: true } }, currentPdfFile: true } },
  } });
  const document = repair?.estimateDocument;
  const pdf = document?.currentPdfFile;
  const items = repair?.estimate?.items ?? [];
  const options = repair?.estimateOptionSet;
  const validOptionLines = Boolean(options?.isActive && options.choices.length > 0 &&
    options.choices.filter(choice => choice.kind === "PLAN").length !== 1 &&
    options.choices.every(choice => (choice.kind === "PLAN" || choice.kind === "ADD_ON") &&
      choice.name.trim() && choice.lines.length > 0 && choice.lines.every(line =>
      (line.lineType === "LABOR" || line.lineType === "PART") && line.itemNameSnapshot.trim() &&
      Number.isSafeInteger(line.quantity) && line.quantity > 0 &&
      Number.isSafeInteger(line.unitPrice) && line.unitPrice >= 0 &&
      !["修理不可による返却", "キャンセルによる返却", "返送料"].includes(line.itemNameSnapshot))));
  if (!repair || !document || !pdf || (snapshot && (repair.estimateOptionSet || document.id !== snapshot.documentId ||
      pdf.id !== snapshot.pdfId || pdf.hash !== snapshot.pdfHash || pdf.storageKey !== snapshot.pdfStorageKey ||
      pdf.fileSize !== snapshot.pdfFileSize || pdf.version !== snapshot.pdfVersion || document.repairs.length !== 1 ||
      document.repairs[0].id !== repairId)) || !repair.estimate ||
      (!items.length && !(allowEmptyCommonLines && !snapshot && validOptionLines)) ||
      items.some(item => ["修理不可による返却", "キャンセルによる返却", "返送料"].includes(item.itemName))) return false;
  const hash = issuedOptionSourceHash(document, repair);
  return (!snapshot || hash === snapshot.sourceHash) && isIssuedOptionPdfCurrent(pdf, document.id, repairId, pdf.id, hash);
}
