import type { Prisma } from "@prisma/client";
import { encodeReopenEvent, isRepairEstimateDocumentArchived } from "@/lib/repair-reopen-approval";
import { assertYen, calculateTaxableAmounts } from "@/lib/pricing-tax";
import { issuedRepairMatchesSnapshot, loadBoundReturnSnapshot } from "@/lib/repair-return-snapshot";
import { ORDER_EXCLUSION_HISTORY } from "@/lib/order-exclusion";

const RETURN_NAMES = new Set(["修理不可による返却", "キャンセルによる返却"]);

export type ReopenMode = "issued" | "draft" | "blank";
export async function reopenReturnedRepair(tx: Prisma.TransactionClient, repairId: number, actorId: number,
  input: { mode: ReopenMode; reason: string } = { mode: "blank", reason: "再開" }) {
  if (!["issued", "draft", "blank"].includes(input.mode) || !input.reason?.trim() || input.reason.length > 500) {
    throw new Error("再開方法と理由を入力してください（500文字以内）。");
  }
  await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" = ${repairId} FOR UPDATE`;
  const repair = await tx.repair.findUnique({ where: { id: repairId }, select: {
    status: true, customerId: true, invoiceId: true, deliveryNoteId: true, estimateDocumentId: true,
    estimate: { select: { id: true, technicalFee: true, partsTotal: true, mechanicCost: true, discountAmount: true,
      shipping: true, taxAmount: true, totalAmount: true, pricingTaxMode: true,
      items: { orderBy: { id: "asc" }, select: { itemName: true, quantity: true, unitPrice: true, type: true, partsMasterId: true,
      sourceAreaSnapshot: true, categoryNameSnapshot: true, targetPartNameSnapshot: true, actionNameSnapshot: true, detailLabelSnapshot: true } } } },
    repairLineItems: { orderBy: { sortOrder: "asc" }, select: { itemNameSnapshot: true, lineType: true, quantity: true, unitPrice: true, partsMasterId: true,
      pricingRuleId: true, repairWorkCategoryId: true, repairWorkActionId: true, targetPartNameId: true,
      categoryNameSnapshot: true, targetPartNameSnapshot: true, actionNameSnapshot: true, detailLabelSnapshot: true } },
  } });
  if (!repair) throw new Error("案件が見つかりません。");
  if (!["修理不可返却", "キャンセル返却"].includes(repair.status)) throw new Error("返却状態の案件だけを再開できます。画面を再読み込みしてください。");
  if (repair.invoiceId != null || repair.deliveryNoteId != null) throw new Error("請求書または納品書があります。発行・入金状況を照合してください。");
  if (repair.estimateDocumentId != null) {
    const oldDocument = await tx.estimateDocument.findUnique({ where: { id: repair.estimateDocumentId },
      select: { customerId: true, repairs: { where: { id: repairId }, select: { id: true } } } });
    if (!oldDocument || oldDocument.customerId !== repair.customerId || oldDocument.repairs.length !== 1) {
      throw new Error("旧見積書と案件の対応を確認できません。再開せず確認してください。");
    }
  }
  if (await tx.shipmentRepair.findFirst({ where: { repairId }, select: { shipmentId: true } })) throw new Error("発送グループの履歴があります。発送・現物の所在を確認してください。");
  if (await tx.payment.findFirst({ where: { repairId }, select: { id: true } })) throw new Error("前受金・返金の履歴があります。決済を照合してください。");
  if (await tx.invoiceRepairSnapshot.findFirst({ where: { repairId }, select: { id: true } })) throw new Error("請求時の案件スナップショットがあります。請求・入金を照合してください。");
  if (await tx.orderRequest.findFirst({ where: { repairId, status: { notIn: ["cancelled", ...ORDER_EXCLUSION_HISTORY] } }, select: { id: true } })) throw new Error("発注依頼があります。発注・入荷状況を照合してください。");
  if (await tx.repairPartAllocation.findFirst({ where: { repairId, state: { not: "RELEASED" } }, select: { id: true } })) throw new Error("有効な部品割当があります。在庫を照合してください。");
  if (await tx.lineManagerSendOutbox.findFirst({ where: { sourceRepairId: repairId, status: { in: ["APPROVED", "CLAIMED", "PRE_SEND_FAILED", "POST_UNCONFIRMED"] } }, select: { id: true } })) throw new Error("未確定のLINE送信待ちがあります。送信状況を照合してください。");
  if (repair.estimateDocumentId && await tx.lineManagerSendOutbox.findFirst({ where: {
    idempotencyKey: { startsWith: `estimate-document-line:${repair.estimateDocumentId}:` },
    status: { in: ["APPROVED", "CLAIMED", "PRE_SEND_FAILED", "POST_UNCONFIRMED"] },
  }, select: { id: true } })) throw new Error("旧見積のLINE送信待ちがあります。送信状況を照合してください。");
  if (await tx.estimateOptionApproval.findUnique({ where: { repairId }, select: { id: true } }) ||
      await tx.estimateOptionSet.findFirst({ where: { repairId, isActive: true }, select: { id: true } })) {
    throw new Error("選択肢付き見積の承認・設定があります。改訂手続きを確認してください。");
  }
  const items = repair.estimate?.items ?? [];
  const lines = repair.repairLineItems;
  const validNames = (names: string[]) => names.length >= 1 && names.length <= 2 && RETURN_NAMES.has(names[0]) &&
    (names.length === 1 || names[1] === "返送料");
  const expectedName = repair.status === "修理不可返却" ? "修理不可による返却" : "キャンセルによる返却";
  if (!repair.estimate || !validNames(items.map(item => item.itemName)) || items[0]?.itemName !== expectedName ||
      !validNames(lines.map(line => line.itemNameSnapshot)) ||
      items.length !== lines.length || items.some((item, i) => item.itemName !== lines[i].itemNameSnapshot ||
        item.quantity !== 1 || lines[i].quantity !== 1 || item.unitPrice !== lines[i].unitPrice ||
        item.unitPrice < 0 || item.type !== "labor" || item.partsMasterId != null || item.sourceAreaSnapshot != null ||
        item.categoryNameSnapshot != null || item.targetPartNameSnapshot != null || item.actionNameSnapshot != null || item.detailLabelSnapshot != null) ||
      lines.some(line => line.lineType !== "LABOR" || line.partsMasterId != null || line.pricingRuleId != null ||
        line.repairWorkCategoryId != null || line.repairWorkActionId != null || line.targetPartNameId != null ||
        line.categoryNameSnapshot != null || line.targetPartNameSnapshot != null || line.actionNameSnapshot != null || line.detailLabelSnapshot != null)) {
    throw new Error("現在の明細が返却専用の構成と一致しません。明細を確認してください。");
  }
  const charge = assertYen(items[0].unitPrice);
  const shipping = items.length === 2 ? assertYen(items[1].unitPrice) : 0;
  const mode = repair.estimate.pricingTaxMode;
  if ((mode !== "INCLUSIVE" && mode !== "EXCLUSIVE") || repair.estimate.technicalFee !== charge ||
      repair.estimate.partsTotal !== 0 || repair.estimate.mechanicCost !== 0 || repair.estimate.discountAmount !== 0 ||
      repair.estimate.shipping !== 0) throw new Error("返却時の請求金額を照合できません。再開せず確認してください。");
  const totals = calculateTaxableAmounts(assertYen(charge + shipping), mode);
  if (repair.estimate.taxAmount !== totals.taxAmount || repair.estimate.totalAmount !== totals.totalAmount) {
    throw new Error("返却時の税込金額を照合できません。再開せず確認してください。");
  }
  const latestDocument = await tx.estimateDocument.findFirst({ orderBy: { id: "desc" }, select: { id: true } });
  const boundary = latestDocument?.id ?? 0;
  if (repair.estimateDocumentId != null && repair.estimateDocumentId > boundary) throw new Error("旧見積書を照合できません。再開せず確認してください。");
  const returnLog = await tx.repairStatusLog.findFirst({ where: { repairId, status: repair.status },
    orderBy: { id: "desc" }, select: { id: true } });
  let snapshot: Record<string, unknown> | null = null;
  if (input.mode !== "blank") {
    if (repair.estimateDocumentId != null && await isRepairEstimateDocumentArchived(tx, repairId, repair.estimateDocumentId)) {
      throw new Error("旧見積書は履歴です。新規の空の見積から再発行してください。");
    }
    snapshot = returnLog ? await loadBoundReturnSnapshot(tx, repairId, returnLog.id) : null;
    const estimate = snapshot?.estimate as Record<string, unknown> | undefined;
    const items = snapshot?.items;
    const snapshotLines = snapshot?.lines;
    if (!snapshot || snapshot.documentId !== repair.estimateDocumentId || !Number.isSafeInteger(snapshot.pdfId) ||
        !estimate || estimate.id !== repair.estimate.id || !Array.isArray(items) || !items.length || !Array.isArray(snapshotLines) ||
        items.length !== snapshotLines.length || !["INCLUSIVE", "EXCLUSIVE"].includes(String(estimate.pricingTaxMode)) ||
        !["technicalFee", "partsTotal", "mechanicCost", "discountAmount", "shipping", "taxAmount", "totalAmount"].every(key =>
          Number.isSafeInteger(estimate[key]) && Number(estimate[key]) >= 0) ||
        items.some((item: Record<string, unknown>) => !Number.isSafeInteger(item.id) || !item.itemName ||
          !Number.isSafeInteger(item.quantity) || Number(item.quantity) < 1 || !Number.isSafeInteger(item.unitPrice) || Number(item.unitPrice) < 0) ||
        snapshotLines.some((line: Record<string, unknown>) => !Number.isSafeInteger(line.id) || line.relatedWorkLineItemId != null)) {
      throw new Error("この返却で復元可能な発行済み見積の履歴がありません。旧PDFを参考に手動で明細を再入力・再発行する場合は『新規の空の見積』を選んでください。");
    }
    const old = await tx.estimateDocument.findUnique({ where: { id: snapshot.documentId as number },
      include: { currentPdfFile: true, repairs: { select: { id: true } } } });
    if (!old || !old.currentPdfFile || old.repairs.length !== 1 || old.repairs[0].id !== repairId || old.currentPdfFile.id !== snapshot.pdfId ||
        old.currentPdfFile.hash !== snapshot.pdfHash || old.currentPdfFile.storageKey !== snapshot.pdfStorageKey ||
        old.currentPdfFile.fileSize !== snapshot.pdfFileSize || old.currentPdfFile.version !== snapshot.pdfVersion ||
        old.currentPdfFile.status !== "current") throw new Error("保存済み見積PDFを照合できません。新規見積を選ぶか履歴を確認してください。");
  }
  await tx.repairStatusLog.create({ data: { repairId, status: encodeReopenEvent({ boundary,
    oldDocumentId: repair.estimateDocumentId, charge, shipping, tax: totals.taxAmount,
    total: totals.totalAmount, taxMode: mode, mode: input.mode, reason: input.reason,
    returnLogId: returnLog?.id }), changedBy: actorId } });
  await tx.orderRequest.updateMany({
    where: { repairId, status: "excluded" }, data: { status: "exclusion_resolved" },
  });
  await tx.estimateItem.deleteMany({ where: { estimateId: repair.estimate.id } });
  await tx.repairLineItem.deleteMany({ where: { repairId } });
  const previous = snapshot?.estimate as Record<string, unknown> | undefined;
  await tx.estimate.update({ where: { id: repair.estimate.id }, data: previous ? {
    technicalFee: previous.technicalFee as number, partsTotal: previous.partsTotal as number,
    mechanicCost: previous.mechanicCost as number, discountAmount: previous.discountAmount as number,
    shipping: previous.shipping as number, taxAmount: previous.taxAmount as number,
    totalAmount: previous.totalAmount as number, pricingTaxMode: previous.pricingTaxMode as string,
  } : { technicalFee: 0, partsTotal: 0, mechanicCost: 0, discountAmount: 0, shipping: 0, taxAmount: 0, totalAmount: 0 } });
  if (snapshot) {
    await tx.estimateItem.createMany({ data: (snapshot.items as Record<string, unknown>[]).map(item => ({ ...item,
      estimateId: repair.estimate!.id, createdAt: new Date(item.createdAt as string),
      orderedAt: item.orderedAt == null ? null : new Date(item.orderedAt as string),
    })) as Prisma.EstimateItemCreateManyInput[] });
    await tx.repairLineItem.createMany({ data: (snapshot.lines as Record<string, unknown>[]).map(line => ({ ...line,
      repairId, createdAt: new Date(line.createdAt as string), updatedAt: new Date(line.updatedAt as string),
    })) as Prisma.RepairLineItemCreateManyInput[] });
  }
  const status = input.mode === "issued" ? "承認待ち" : "見積中";
  await tx.repair.update({ where: { id: repairId }, data: { status, approvalStatus: "pending", approvalDate: null } });
  if (snapshot && input.mode === "issued" && !(await issuedRepairMatchesSnapshot(tx, repairId, snapshot))) {
    throw new Error("復元した見積と保存済みPDFが一致しません。再開を中止しました。");
  }
  await tx.repairStatusLog.create({ data: { repairId, status, changedBy: actorId } });
  return { status };
}
