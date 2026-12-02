import { createHash } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import { postIntakeRoutingId, PostIntakeRoutingInputError, PostIntakeRoutingConflictError, upsertAiPostIntakeRouting } from "./post-intake-routing";

const MAX_TEXT = 4000;
const MAX_CANDIDATES = 24;
const RESERVED_PAST_REPAIRS = 6;
const MAX_HISTORY = 24;
const MAX_HISTORY_TEXT = 800;
const MAX_LINKS = 20;
const MAX_ESTIMATE_ITEMS = 4;
const PAGE_CONTEXT_BYTES = 448_000;
// Completed work awaiting return still counts as active.
const PAST_STATUSES = ["納品済み", "修理不可返却", "キャンセル返却", "キャンセル"];
type Db = Pick<PrismaClient, "inquiryMessage" | "repair" | "$transaction">;
export class AutoRoutingStaleError extends Error {}

const eligible = {
  direction: "INBOUND" as const, messageType: "TEXT" as const,
  postIntakeRouting: null,
  lineUser: { linkedCustomerId: { not: null } },
  inquiry: { lineUser: { linkedCustomerId: { not: null } } },
};

function boundedText(value: string | null | undefined, limit: number, truncation: { partial: boolean }) {
  if (value == null) return null;
  if (value.length <= limit) return value;
  truncation.partial = true;
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
}

async function repairContext(db: Db | Prisma.TransactionClient, customerId: number) {
  const owner = { customerId, watch: { customerId } };
  const orderBy = [{ updatedAt: "desc" }, { id: "desc" }] satisfies Prisma.RepairOrderByWithRelationInput[];
  const select = {
    id: true, inquiryNumber: true, status: true, approvalStatus: true, receptionDate: true,
    deliveryDateExpected: true, deliveryDateActual: true, updatedAt: true, workSummary: true,
    watch: { select: {
      brand: { select: { name: true, nameEn: true, nameJp: true } },
      model: { select: { name: true, nameEn: true, nameJp: true } }, modelNameInput: true,
      reference: { select: { name: true } }, caseReference: { select: { name: true } },
    } },
    estimate: { select: {
      issuedDate: true, isActive: true,
      items: { orderBy: { id: "asc" }, take: MAX_ESTIMATE_ITEMS + 1, select: { itemName: true } },
    } },
  } satisfies Prisma.RepairSelect;
  const active = await db.repair.findMany({
    where: { ...owner, status: { notIn: PAST_STATUSES } }, orderBy, take: MAX_CANDIDATES + 1, select,
  });
  const past = await db.repair.findMany({
    where: { ...owner, status: { in: PAST_STATUSES } }, orderBy,
    take: Math.max(RESERVED_PAST_REPAIRS, MAX_CANDIDATES - active.length) + 1, select,
  });
  const activeCount = Math.min(active.length, MAX_CANDIDATES - Math.min(RESERVED_PAST_REPAIRS, past.length));
  const pastCount = MAX_CANDIDATES - activeCount;
  const candidates = [...active.slice(0, activeCount), ...past.slice(0, pastCount)].map((repair) => {
    const truncation = { partial: false };
    const watch = repair.watch;
    const context = {
      id: repair.id, inquiryNumber: boundedText(repair.inquiryNumber, 120, truncation),
      status: boundedText(repair.status, 80, truncation), approvalStatus: boundedText(repair.approvalStatus, 80, truncation),
      receptionDate: repair.receptionDate, updatedAt: repair.updatedAt,
      deliveryDateExpected: repair.deliveryDateExpected, deliveryDateActual: repair.deliveryDateActual,
      brand: boundedText(watch.brand.nameEn || watch.brand.name, 120, truncation),
      brandJapanese: boundedText(watch.brand.nameJp, 120, truncation),
      model: boundedText(watch.model?.nameEn || watch.model?.name || watch.modelNameInput, 120, truncation),
      modelJapanese: boundedText(watch.model?.nameJp, 120, truncation),
      reference: boundedText(watch.reference?.name, 120, truncation),
      caseReference: boundedText(watch.caseReference?.name, 120, truncation),
      workSummary: boundedText(repair.workSummary, 400, truncation),
      estimate: repair.estimate ? {
        issuedDate: repair.estimate.issuedDate, isActive: repair.estimate.isActive,
        itemNames: repair.estimate.items.slice(0, MAX_ESTIMATE_ITEMS).map(({ itemName }) => boundedText(itemName, 120, truncation)),
        itemsTruncated: repair.estimate.items.length > MAX_ESTIMATE_ITEMS,
      } : null,
    };
    return { ...context, fieldsTruncated: truncation.partial };
  });
  return { candidates, candidatesTruncated: active.length > activeCount || past.length > pastCount };
}

async function conversationContext(
  db: Db | Prisma.TransactionClient, id: number, lineUserId: number, customerId: number, targetAt: Date,
) {
  const before = (field: "receivedAt" | "sentAt" | "createdAt"): Prisma.InquiryMessageWhereInput => ({
    OR: [{ [field]: { lt: targetAt } }, { [field]: targetAt, id: { lt: id } }],
  });
  const repairLinks = {
    where: { repair: { customerId } }, orderBy: { repairId: "asc" },
    take: MAX_LINKS + 1, select: { repairId: true },
  } as const;
  const rows = await db.inquiryMessage.findMany({
    where: {
      id: { not: id }, lineUserId, lineUser: { linkedCustomerId: customerId },
      inquiry: { lineUserId, lineUser: { linkedCustomerId: customerId } },
      OR: [
        { direction: "INBOUND", ...before("receivedAt") },
        { direction: "OUTBOUND", ...before("sentAt") },
        { direction: "INBOUND", receivedAt: null, ...before("createdAt") },
        { direction: "OUTBOUND", sentAt: null, ...before("createdAt") },
      ],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: MAX_HISTORY + 1,
    select: {
      id: true, inquiryId: true, direction: true, messageType: true, body: true,
      createdAt: true, receivedAt: true, sentAt: true,
      classification: { select: { repairLinks } },
      postIntakeRouting: { select: { customerId: true, repairLinks } },
      confirmedLineManagerSendOutbox: { select: {
        status: true, inquiryId: true, lineManagerChat: { select: { lineUserId: true } },
        sourceRepair: { select: { id: true, customerId: true } },
      } },
    },
  });
  const history = rows.slice(0, MAX_HISTORY).map((row) => {
    const at = (row.direction === "INBOUND" ? row.receivedAt : row.sentAt) ?? row.createdAt;
    const legacy = row.classification?.repairLinks ?? [];
    const direct = row.postIntakeRouting?.customerId === customerId ? row.postIntakeRouting.repairLinks : [];
    const outbox = row.confirmedLineManagerSendOutbox;
    const sourceRepair = row.direction === "OUTBOUND" && outbox?.status === "CONFIRMED" &&
      outbox.inquiryId === row.inquiryId && outbox.lineManagerChat.lineUserId === lineUserId &&
      outbox.sourceRepair?.customerId === customerId ? outbox.sourceRepair : null;
    const ids = [...new Set([
      ...legacy.map(({ repairId }) => repairId), ...direct.map(({ repairId }) => repairId),
      ...(sourceRepair ? [sourceRepair.id] : []),
    ])].sort((a, b) => a - b);
    const truncation = { partial: false };
    return {
      id: row.id, direction: row.direction, messageType: row.messageType, at: at.toISOString(),
      text: row.messageType === "TEXT" ? boundedText(row.body, MAX_HISTORY_TEXT, truncation) : null,
      textTruncated: truncation.partial, repairIds: ids.slice(0, MAX_LINKS), repairLinksTruncated: ids.length > MAX_LINKS,
    };
  }).sort((a, b) => a.at.localeCompare(b.at) || a.id - b.id);
  return { history, historyTruncated: rows.length > MAX_HISTORY };
}

async function snapshot(db: Db | Prisma.TransactionClient, id: number) {
  const message = await db.inquiryMessage.findUnique({
    where: { id },
    select: {
      id: true, lineUserId: true, inquiryId: true, body: true, createdAt: true, receivedAt: true,
      direction: true, messageType: true, postIntakeRouting: { select: { id: true } },
      classification: { select: { source: true, repairLinks: { select: { repairId: true } } } },
      lineUser: { select: { linkedCustomerId: true } },
      inquiry: { select: { lineUserId: true, lineUser: { select: { linkedCustomerId: true } } } },
    },
  });
  if (!message || message.direction !== "INBOUND" || message.messageType !== "TEXT" ||
      !message.body?.trim() || message.body.length > MAX_TEXT ||
      message.postIntakeRouting || message.classification?.source === "MANUAL" || message.classification?.repairLinks.length ||
      !message.lineUser.linkedCustomerId || message.lineUserId !== message.inquiry.lineUserId ||
      message.lineUser.linkedCustomerId !== message.inquiry.lineUser.linkedCustomerId) return null;
  const customerId = message.lineUser.linkedCustomerId;
  const targetAt = message.receivedAt ?? message.createdAt;
  const [repairs, conversation] = await Promise.all([
    repairContext(db, customerId),
    conversationContext(db, id, message.lineUserId, customerId, targetAt),
  ]);
  const context = { text: message.body, at: targetAt.toISOString(), ...repairs, ...conversation };
  const inputFingerprint = createHash("sha256").update(JSON.stringify({
    id, customerId, lineUserId: message.lineUserId, inquiryId: message.inquiryId, context,
  })).digest("hex");
  return { id, customerId, context, inputFingerprint };
}

export async function pendingAutoRouting(db: Db, options: { afterId?: number; messageId?: number; limit?: number }) {
  const { afterId, messageId, limit = 1 } = options;
  if ((afterId === undefined) === (messageId === undefined) ||
      afterId !== undefined && (!Number.isSafeInteger(afterId) || afterId < 0) ||
      messageId !== undefined && (!Number.isSafeInteger(messageId) || messageId <= 0) ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 30 || messageId !== undefined && limit !== 1) {
    throw new PostIntakeRoutingInputError("Invalid selection");
  }
  const readItem = (id: number) => db.$transaction((tx) => snapshot(tx, id), {
    isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
  });
  if (messageId !== undefined) {
    const item = await readItem(messageId);
    return { items: item ? [item] : [], nextAfterId: null };
  }
  // Scan a bounded page and return a cursor even when all rows in it fail deeper ownership checks.
  const rows = await db.inquiryMessage.findMany({
    where: { ...eligible, id: { gt: afterId! }, body: { not: null } },
    orderBy: { id: "asc" }, take: Math.max(40, limit * 4), select: { id: true },
  });
  const items = [];
  let lastId = afterId!;
  let remainingBytes = PAGE_CONTEXT_BYTES;
  for (const row of rows) {
    const item = await readItem(row.id);
    if (item) {
      const bytes = Buffer.byteLength(JSON.stringify(item)) + 1;
      if (items.length && bytes > remainingBytes) return { items, nextAfterId: lastId };
      remainingBytes -= bytes;
      items.push(item);
    }
    lastId = row.id;
    if (items.length === limit) break;
  }
  return { items, nextAfterId: rows.length === Math.max(40, limit * 4) || items.length === limit ? lastId : null };
}

export function parseAutoProposal(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new PostIntakeRoutingInputError("Invalid body");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).sort().join(",") !== "confidence,customerId,evidence,hasGeneralContent,hasUnassignedContent,inputFingerprint,messageId,repairIds" ||
      typeof body.inputFingerprint !== "string" || !/^[a-f0-9]{64}$/.test(body.inputFingerprint) ||
      !Array.isArray(body.repairIds) || body.repairIds.length > MAX_LINKS || new Set(body.repairIds).size !== body.repairIds.length ||
      body.repairIds.some((id) => typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) ||
      !["LOW", "MEDIUM", "HIGH"].includes(body.confidence as string) ||
      typeof body.evidence !== "string" || body.evidence.length > 500 ||
      typeof body.hasGeneralContent !== "boolean" || typeof body.hasUnassignedContent !== "boolean") {
    throw new PostIntakeRoutingInputError("Invalid proposal");
  }
  const messageId = postIntakeRoutingId(body.messageId);
  const customerId = postIntakeRoutingId(body.customerId);
  return { messageId, customerId, inputFingerprint: body.inputFingerprint as string,
    repairIds: body.repairIds as number[], confidence: body.confidence as "LOW" | "MEDIUM" | "HIGH",
    evidence: body.evidence, hasGeneralContent: body.hasGeneralContent,
    hasUnassignedContent: body.hasUnassignedContent };
}

export async function applyAutoRouting(db: Db, value: unknown) {
  const proposal = parseAutoProposal(value);
  const current = await snapshot(db, proposal.messageId);
  if (!current || current.customerId !== proposal.customerId) throw new AutoRoutingStaleError();
  if (current.inputFingerprint !== proposal.inputFingerprint) throw new AutoRoutingStaleError();
  const guard = async (tx: Prisma.TransactionClient) => {
    const fresh = await snapshot(tx, proposal.messageId);
    if (!fresh || fresh.customerId !== proposal.customerId || fresh.inputFingerprint !== proposal.inputFingerprint) throw new AutoRoutingStaleError();
    const { context } = fresh;
    const { evidence, repairIds, confidence, hasGeneralContent, hasUnassignedContent } = proposal;
    if (evidence !== "" && (!evidence.trim() ||
        !(context.text.includes(evidence) || context.history.some(({ text }) => text?.includes(evidence))))) {
      throw new PostIntakeRoutingInputError("Evidence must quote supplied conversation text");
    }
    if (repairIds.length) {
      const candidateIds = new Set(context.candidates.map(({ id }) => id));
      if (confidence !== "HIGH" || !evidence || repairIds.some((id) => !candidateIds.has(id))) {
        throw new PostIntakeRoutingInputError("Unsafe Repair association");
      }
    } else if (!hasUnassignedContent && (!hasGeneralContent || confidence !== "HIGH")) {
      throw new PostIntakeRoutingInputError("Missing routing flag");
    }
  };
  const result = await upsertAiPostIntakeRouting(db, proposal.customerId, proposal.messageId, {
    repairIds: proposal.repairIds, confidence: proposal.confidence, evidence: proposal.evidence,
    hasGeneralContent: proposal.hasGeneralContent, hasUnassignedContent: proposal.hasUnassignedContent,
  }, guard);
  if (result.status !== "saved") throw new PostIntakeRoutingConflictError();
  return { status: "saved" };
}
