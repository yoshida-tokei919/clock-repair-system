import type { Prisma, PrismaClient } from "@prisma/client";
import { parseReopenEvent, REOPEN_EVENT_PREFIX, type ReopenEvent } from "@/lib/repair-reopen-event";
import { isRepairEstimateDocumentArchived } from "@/lib/repair-reopen-archive";
export { encodeReopenEvent, parseReopenEvent, REOPEN_EVENT_PREFIX } from "@/lib/repair-reopen-event";
export type { ReopenEvent } from "@/lib/repair-reopen-event";
export { isRepairEstimateDocumentArchived } from "@/lib/repair-reopen-archive";

export class ReopenApprovalError extends Error {}
export class HistoricalEstimateDocumentError extends Error {}

/** Reject regeneration of a document retained as historical by any reopened repair. */
export async function assertEstimateDocumentNotArchived(db: PrismaClient | Prisma.TransactionClient, documentId: number) {
  if (await isEstimateDocumentRetained(db, documentId)) {
    throw new HistoricalEstimateDocumentError("再開前の見積書は履歴として保存されています。PDFを再生成できません。");
  }
}

async function reopenEventsForDocument(db: PrismaClient | Prisma.TransactionClient, documentId: number) {
  const events = await db.repairStatusLog.findMany({
    where: { status: { startsWith: REOPEN_EVENT_PREFIX, contains: `:${documentId}:` } },
    select: { status: true },
  });
  return events.map(event => parseReopenEvent(event.status)).filter((event): event is ReopenEvent => event !== null && event.oldDocumentId === documentId);
}

export async function isEstimateDocumentRetained(db: PrismaClient | Prisma.TransactionClient, documentId: number) {
  return (await reopenEventsForDocument(db, documentId)).length > 0;
}

export async function isEstimateDocumentArchived(db: PrismaClient | Prisma.TransactionClient, documentId: number) {
  const events = await reopenEventsForDocument(db, documentId);
  return events.some(event => event.mode !== "issued");
}

/** The event records the largest document ID visible while the repair was locked. */
export async function assertFreshReopenEstimate(tx: Prisma.TransactionClient, repairId: number, repair: {
  estimateDocumentId: number | null;
  estimate: { items: { itemName: string; quantity: number; unitPrice: number; createdAt: Date }[] } | null;
}, options: { allowEmptyCommonLines?: boolean } = {}) {
  const event = await tx.repairStatusLog.findFirst({
    where: { repairId, status: { startsWith: REOPEN_EVENT_PREFIX } },
    orderBy: { id: "desc" }, select: { status: true, changedAt: true },
  });
  if (!event) return;
  const marker = parseReopenEvent(event.status);
  if (marker?.mode === "issued" && marker.oldDocumentId != null && repair.estimateDocumentId === marker.oldDocumentId) {
    if (await isRepairEstimateDocumentArchived(tx, repairId, marker.oldDocumentId)) {
      throw new ReopenApprovalError("旧見積書は履歴です。新しい見積書を発行してください。");
    }
    const { issuedRepairMatchesSnapshot, loadBoundReturnSnapshot } = await import("@/lib/repair-return-snapshot");
    const snapshot = marker.returnLogId ? await loadBoundReturnSnapshot(tx, repairId, marker.returnLogId) : null;
    if (!snapshot || !(await issuedRepairMatchesSnapshot(tx, repairId, snapshot))) {
      throw new ReopenApprovalError("復元した見積と保存済みPDFが一致しません。新しい見積書を発行してください。");
    }
    return;
  }
  if (!marker || !repair.estimateDocumentId || repair.estimateDocumentId <= marker.boundary ||
      !repair.estimate || (!options.allowEmptyCommonLines && !repair.estimate.items.length) ||
      repair.estimate.items.some(item => !item.itemName.trim() || item.quantity <= 0 || item.unitPrice < 0 ||
        item.itemName === "修理不可による返却" || item.itemName === "キャンセルによる返却" || item.itemName === "返送料")) {
    throw new ReopenApprovalError("再開後の見積明細を保存し、新しい見積書を発行してから承認してください。");
  }
  const document = await tx.estimateDocument.findUnique({
    where: { id: repair.estimateDocumentId },
    select: { currentPdfFile: { select: { generatedAt: true, status: true, storageKey: true, hash: true } } },
  });
  const pdf = document?.currentPdfFile;
  if (!pdf || pdf.status !== "current" || !pdf.storageKey || !pdf.hash || pdf.generatedAt <= event.changedAt ||
      repair.estimate.items.some(item => item.createdAt > pdf.generatedAt)) {
    throw new ReopenApprovalError("再開後の見積PDFを発行してから承認してください。");
  }
  const { issuedRepairMatchesSnapshot } = await import("@/lib/repair-return-snapshot");
  if (!(await issuedRepairMatchesSnapshot(tx, repairId, undefined, options.allowEmptyCommonLines))) {
    throw new ReopenApprovalError("新しい見積書の内容とPDFが一致しません。再発行してください。");
  }
}
