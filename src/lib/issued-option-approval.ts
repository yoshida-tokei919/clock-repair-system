import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { approvedOptionLines, commonEstimateAmountMatches, isIssuedOptionPdfCurrent, isSameOptionApproval, issuedOptionSourceHash, lockEstimateOptions, optionApprovalTokenMatches, parseOptionSet, realCommonLineCount, selectedOptionTotal, validateOptionSelection } from "@/lib/estimate-options";
import { assertYen, sumCustomerLines } from "@/lib/pricing-tax";
import { reconcileRepairPartAllocations } from "@/lib/repair-part-allocation";
import { addStatusLogIfMissing } from "@/app/api/customer/repairs/[id]/_workflow";
import { assertFreshReopenEstimate, isEstimateDocumentArchived } from "@/lib/repair-reopen-approval";
import { assertApprovalReturnAddress } from "@/lib/return-address";
import { approvalAuditStatus } from "@/lib/repair-approval-audit";
import { optionApproverName } from "@/lib/option-approver-name";

export class OptionApprovalConflict extends Error {
  status = 409;
}
export class OptionApprovalInputError extends Error {}
export class OptionApprovalNotFound extends Error {}

export type Submission = { repairId?: unknown; planChoiceId?: unknown; addOnChoiceIds?: unknown; approverName?: unknown; pdfFileId?: unknown; optionSourceHash?: unknown; expectedGrossAmount?: unknown };

const repairInclude = Prisma.validator<Prisma.RepairInclude>()({
  customer: { select: { type: true, pricingTaxMode: true } },
  watch: { include: { brand: true, model: true, reference: true, caseReference: true } },
  estimate: { include: { items: { orderBy: { id: "asc" }, include: { partsMaster: { select: { grade: true, notes2: true } } } } } },
  estimateOptionSet: { include: { choices: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }], include: { lines: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }] } } } } },
  estimateOptionApproval: true,
});
const documentInclude = Prisma.validator<Prisma.EstimateDocumentInclude>()({ currentPdfFile: true, customer: { select: { type: true, name: true, companyName: true, address: true } } });

export async function currentIssuedOptionPreview(repairId: number, db: typeof prisma = prisma) {
  const repair = await db.repair.findUnique({ where: { id: repairId }, include: repairInclude });
  const document = repair?.estimateDocumentId ? await db.estimateDocument.findUnique({ where: { id: repair.estimateDocumentId }, include: documentInclude }) : null;
  const pdf = document?.currentPdfFile;
  const sourceHash = repair && document && repair.customerId === document.customerId ? issuedOptionSourceHash(document, repair) : null;
  const current = Boolean(repair && document && pdf && sourceHash && isIssuedOptionPdfCurrent(pdf, document.id, repairId, pdf.id, sourceHash));
  return { repair, document, pdf, sourceHash, current };
}

export function optionApprovalStatusAllowed(kind: "public" | "admin", status: string): boolean {
  return kind === "public" ? status === "承認待ち" : ["承認待ち", "見積中"].includes(status);
}

export function sameApprovalChannel(previous: { approvalMethod: string; approvedAt: Date },
  mode: { kind: "public" } | { kind: "admin"; source: "line" | "other"; decisionAt: Date }): boolean {
  return previous.approvalMethod === (mode.kind === "admin" ? `admin-proxy-${mode.source}` : "public-share") &&
    (mode.kind === "public" || previous.approvedAt.getTime() === mode.decisionAt.getTime());
}


export async function approveIssuedOptions(body: Submission, mode: { kind: "public"; token: string } | { kind: "admin"; repairId: number; actorId: number; source: "line" | "other"; decisionAt: Date },
  deps: { db?: typeof prisma; reconcile?: typeof reconcileRepairPartAllocations } = {}) {
  const db = deps.db ?? prisma;
  const reconcile = deps.reconcile ?? reconcileRepairPartAllocations;
  const token = mode.kind === "public" ? mode.token : "";
    // A repair token identifies exactly one repair. A document token may name a
    // repair only after membership and the document's B2B owner are verified.
    const tokenRepair = mode.kind === "public" ? await db.repair.findUnique({ where: { publicToken: token }, select: { id: true } }) : null;
    const tokenDocument = mode.kind === "public" && !tokenRepair ? await db.estimateDocument.findUnique({ where: { publicToken: token }, select: { id: true, publicToken: true, customerId: true, repairs: { select: { id: true } } } }) : null;
    if (mode.kind === "public" && !tokenRepair && !tokenDocument) throw new OptionApprovalNotFound("共有URLが見つかりません。");
    const repairId = mode.kind === "admin" ? mode.repairId : tokenRepair?.id ?? body.repairId;
    if (!Number.isSafeInteger(repairId) || (repairId as number) < 1 ||
        (tokenRepair && body.repairId !== undefined && body.repairId !== repairId) ||
        (tokenDocument && !tokenDocument.repairs.some(repair => repair.id === repairId))) {
      throw new OptionApprovalNotFound("対象案件が見つかりません。");
    }
    const result = await db.$transaction(async tx => {
      await lockEstimateOptions(tx, repairId as number);
      // Same order as PDF publishing: document -> repair -> option rows.
      const documentId = tokenDocument?.id ?? (await tx.repair.findUnique({ where: { id: repairId as number }, select: { estimateDocumentId: true } }))?.estimateDocumentId;
      if (!documentId) throw new OptionApprovalConflict("見積書が発行されていません。");
      await tx.$queryRaw`SELECT "id" FROM "EstimateDocument" WHERE "id" = ${documentId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" = ${repairId} FOR UPDATE`;
      const repair = await tx.repair.findUnique({ where: { id: repairId as number }, include: repairInclude });
      const document = await tx.estimateDocument.findUnique({ where: { id: documentId }, include: documentInclude });
      if (!repair || !document || repair.estimateDocumentId !== documentId || repair.customerId !== document.customerId ||
          mode.kind === "public" && !optionApprovalTokenMatches(mode.token, tokenRepair, tokenDocument, { id: repair.id, publicToken: repair.publicToken,
            customerId: repair.customerId, customerType: repair.customer.type, estimateDocumentId: repair.estimateDocumentId })) {
        throw new OptionApprovalConflict("共有URLの対象案件が一致しません。");
      }
      const approverName = optionApproverName(repair.customer.type, document.customer.name, body.approverName);
      if (!approverName) throw new OptionApprovalInputError("承認者名と見積内容を確認してください。");
      if (await isEstimateDocumentArchived(tx, documentId)) {
        throw new OptionApprovalConflict("再開前の見積書は履歴です。新しい見積書を確認してください。");
      }
      await assertFreshReopenEstimate(tx, repair.id, repair, { allowEmptyCommonLines: true });
      const pdf = document.currentPdfFile;
      if (!pdf || pdf.id !== body.pdfFileId || pdf.status !== "current" || pdf.estimateDocumentId !== document.id || !pdf.storageKey || !pdf.hash || !pdf.fileSize) {
        throw new OptionApprovalConflict("見積PDFが更新されました。ページを読み直してください。");
      }
      const requestedAddOns = Array.isArray(body.addOnChoiceIds) ? [...body.addOnChoiceIds].sort((a, b) => a - b) : body.addOnChoiceIds;
      const previous = repair.estimateOptionApproval;
      if (previous) {
        if (isSameOptionApproval(previous, { pdfFileId: pdf.id, planChoiceId: body.planChoiceId, addOnChoiceIds: requestedAddOns,
          approverName, optionSourceHash: body.optionSourceHash as string }) && sameApprovalChannel(previous, mode) && repair.approvalStatus === "approved" &&
            !["キャンセル", "キャンセル返却", "修理不可返却", "納品済み"].includes(repair.status)) {
          if (mode.kind === "admin" && body.expectedGrossAmount !== previous.grossAmount) throw new OptionApprovalConflict("確認した税込合計が承認記録と一致しません。");
          return { alreadyApproved: true, grossAmount: previous.grossAmount, taxAmount: previous.taxAmount };
        }
        throw new OptionApprovalConflict("この案件は承認済みです。改訂見積の再承認は現在できません。");
      }
      if (repair.approvalStatus !== "pending" || !optionApprovalStatusAllowed(mode.kind, repair.status) || !repair.estimate || !repair.estimateOptionSet?.isActive ||
          !["INCLUSIVE", "EXCLUSIVE"].includes(document.pricingTaxMode) || repair.estimate.pricingTaxMode !== document.pricingTaxMode ||
          repair.customer.pricingTaxMode !== document.pricingTaxMode || repair.estimate.discountAmount !== 0 || repair.estimate.shipping !== 0) {
        throw new OptionApprovalConflict("この見積は選択承認できません。");
      }
      if (repair.partsAllocationLegacy) throw new OptionApprovalConflict("旧形式の部品引当案件は選択承認できません。工房へご連絡ください。");
      try { assertApprovalReturnAddress(repair.customer.type, repair); }
      catch { throw new OptionApprovalConflict("返送先を確認・入力してから承認してください。"); }
      const set = repair.estimateOptionSet;
      parseOptionSet(set, realCommonLineCount(repair.estimate.items));
      const sourceHash = issuedOptionSourceHash(document, repair);
      if (!isIssuedOptionPdfCurrent(pdf, document.id, repair.id, body.pdfFileId as number, sourceHash) || body.optionSourceHash !== sourceHash) {
        throw new OptionApprovalConflict("発行時の見積内容が変わりました。PDFの再発行が必要です。");
      }
      const { plan, addOns } = validateOptionSelection(set, body.planChoiceId, requestedAddOns);
      const commonLines = repair.estimate.items;
      if (!commonEstimateAmountMatches(commonLines, repair.estimate, document.pricingTaxMode as "INCLUSIVE" | "EXCLUSIVE")) throw new OptionApprovalConflict("共通明細の金額が一致しません。");
      const totals = selectedOptionTotal(commonLines, plan, addOns, document.pricingTaxMode as "INCLUSIVE" | "EXCLUSIVE");
      if (mode.kind === "admin" && body.expectedGrossAmount !== totals.grossAmount) throw new OptionApprovalConflict("確認した税込合計が現在の見積と一致しません。ページを読み直してください。");
      const selectedLines = approvedOptionLines(realCommonLineCount(commonLines), plan, addOns);
      const existingLines = await tx.repairLineItem.findMany({ where: { repairId: repair.id }, select: { sortOrder: true } });
      const firstSortOrder = Math.max(-1, ...existingLines.map(line => line.sortOrder)) + 1;
      if (selectedLines.length > 0) await tx.estimateItem.createMany({ data: selectedLines.map(line => ({
        estimateId: repair.estimate!.id, itemName: line.itemNameSnapshot, quantity: line.quantity, quantityUnit: line.quantityUnit, unitPrice: line.unitPrice,
        type: line.lineType === "PART" ? "part" : "labor", partsMasterId: line.partsMasterId,
        sourceAreaSnapshot: line.workTypeSnapshot?.toLowerCase() ?? null, categoryNameSnapshot: line.categoryNameSnapshot,
        targetPartNameSnapshot: line.targetPartNameSnapshot, actionNameSnapshot: line.actionNameSnapshot,
        detailLabelSnapshot: line.detailLabelSnapshot, b2cDisplayNameSnapshot: line.displayNameSnapshot,
      })) });
      if (selectedLines.length > 0) await tx.repairLineItem.createMany({ data: selectedLines.map((line, index) => ({
        repairId: repair.id, lineType: line.lineType, partsMasterId: line.partsMasterId, pricingRuleId: line.pricingRuleId,
        repairWorkCategoryId: line.repairWorkCategoryId, repairWorkActionId: line.repairWorkActionId, targetPartNameId: line.targetPartNameId,
        itemNameSnapshot: line.itemNameSnapshot, estimateDisplayNameSnapshot: line.displayNameSnapshot ?? line.itemNameSnapshot,
        b2bDisplayNameSnapshot: line.displayNameSnapshot ?? line.itemNameSnapshot, notesForCustomerSnapshot: line.notesForCustomerSnapshot,
        categoryNameSnapshot: line.categoryNameSnapshot, actionNameSnapshot: line.actionNameSnapshot, targetPartNameSnapshot: line.targetPartNameSnapshot,
        detailLabelSnapshot: line.detailLabelSnapshot, quantity: line.quantity, quantityUnit: line.quantityUnit, unitPrice: line.unitPrice,
        amount: assertYen(line.quantity * line.unitPrice), showPriceB2b: true, sortOrder: firstSortOrder + index,
      })) });
      const technicalFee = assertYen(repair.estimate.technicalFee + sumCustomerLines(selectedLines.filter(line => line.lineType === "LABOR")));
      const partsTotal = assertYen(repair.estimate.partsTotal + sumCustomerLines(selectedLines.filter(line => line.lineType === "PART")));
      await tx.estimate.update({ where: { id: repair.estimate.id }, data: { technicalFee, partsTotal, totalAmount: totals.totalAmount, taxAmount: totals.taxAmount } });
      const approvedAt = mode.kind === "admin" ? mode.decisionAt : new Date();
      await tx.repair.update({ where: { id: repair.id }, data: { approvalStatus: "approved", approvalDate: approvedAt } });
      await tx.estimateOptionApproval.create({ data: {
        repairId: repair.id, estimateDocumentId: document.id, pdfFileId: pdf.id, pdfVersion: pdf.version,
        optionSetId: set.id, optionSourceHash: sourceHash, planChoiceId: plan?.id ?? null,
        addOnChoiceIds: requestedAddOns as Prisma.InputJsonValue,
        lineSnapshot: JSON.parse(JSON.stringify({ commonLines, selectedLines, totals })) as Prisma.InputJsonValue,
        approverName, approvalMethod: mode.kind === "admin" ? `admin-proxy-${mode.source}` : "public-share", grossAmount: totals.grossAmount, taxAmount: totals.taxAmount, approvedAt,
      } });
      const reconciled = await reconcile(tx, repair.id, { allowAdvanceFromApproval: true });
      await addStatusLogIfMissing(tx, repair.id, reconciled.status, mode.kind === "admin" ? new Date() : approvedAt);
      if (mode.kind === "admin") {
        await tx.repairStatusLog.create({ data: { repairId: repair.id, status: approvalAuditStatus("RECORDED", approvedAt), changedBy: mode.actorId } });
      }
      return { alreadyApproved: false, grossAmount: totals.grossAmount, taxAmount: totals.taxAmount };
    }, { timeout: 20_000 });
    return result;
}
