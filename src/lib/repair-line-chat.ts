import type { PrismaClient } from "@prisma/client";
import { parseInquiryLineReply, InquiryLineChatInputError, InquiryLineChatNotFoundError, InquiryLineChatUnavailableError } from "./inquiry-line-chat";
import { createApprovedLineManagerSendOutbox, type LineManagerSendOutboxDb } from "./line-manager-send-outbox";

export type RepairLineChatDb = LineManagerSendOutboxDb & Pick<PrismaClient, "inquiryWatch" | "inquiryMessage">;
const MESSAGE_LIMIT = 200;
const UNCLASSIFIED_LIMIT = 50;
const PENDING_OUTBOX_LIMIT = 20;

async function origin(db: RepairLineChatDb, repairId: number) {
  if (!Number.isSafeInteger(repairId) || repairId <= 0) throw new InquiryLineChatInputError("Invalid Repair ID");
  const repair = await db.repair.findUnique({
    where: { id: repairId },
    select: { id: true, customerId: true, inquiryWatchPromotion: { select: { id: true, inquiryId: true, promotedRepairId: true, promotedAt: true, inquiry: { select: { status: true, conversationSummary: true, firstReceivedAt: true, lastReceivedAt: true, analyses: { where: { status: { not: "FAILED" }, conversationSummary: { not: null } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 1, select: { completedAt: true, createdAt: true } }, lineUser: { select: { linkedCustomerId: true, lineManagerChat: { select: { id: true, verifiedAt: true } } } } } } } } },
  });
  if (!repair) throw new InquiryLineChatNotFoundError("Repair not found");
  const promotion = repair.inquiryWatchPromotion;
  return { customerId: repair.customerId, promotion: promotion?.promotedRepairId === repairId && promotion.inquiry.lineUser.linkedCustomerId === repair.customerId ? promotion : null };
}

export async function getRepairLineChat(db: RepairLineChatDb, repairId: number) {
  const { customerId, promotion } = await origin(db, repairId);
  const inquiryId = promotion?.inquiryId ?? null;
  const [rows, unclassifiedGroups, outboxes, watches] = await Promise.all([
    db.inquiryMessage.findMany({
      where: {
        lineUser: { linkedCustomerId: customerId },
        inquiry: { lineUser: { linkedCustomerId: customerId } },
        OR: [
          ...(promotion ? [{ inquiryId: promotion.inquiryId, classification: { repairLinks: { some: { repairId } } } }] : []),
          { postIntakeRouting: { customerId, repairLinks: { some: { repairId, customerId } } } },
        ],
      }, orderBy: { id: "desc" }, take: MESSAGE_LIMIT + 1,
      select: {
        id: true, inquiryId: true, lineUserId: true, inquiry: { select: { lineUserId: true } },
        direction: true, messageType: true, body: true, receivedAt: true, sentAt: true, createdAt: true, status: true,
        files: { orderBy: { id: "asc" }, select: { id: true, mimeType: true, width: true, height: true, uploadStatus: true } },
        classification: { select: { scope: true, source: true, confidence: true, confirmedAt: true,
          watchLinks: { select: { inquiryWatchId: true } }, repairLinks: { where: { repairId }, select: { repairId: true } },
        } },
        postIntakeRouting: { select: { customerId: true, repairLinks: { where: { repairId, customerId }, select: { repairId: true } } } },
      },
    }),
    // Received time is the event time; keep null timestamps in a bounded fallback partition.
    Promise.all([true, false].map((hasReceivedAt) => db.inquiryMessage.findMany({
      where: {
        direction: "INBOUND",
        lineUser: { linkedCustomerId: customerId },
        inquiry: { lineUser: { linkedCustomerId: customerId } },
        NOT: [
          { classification: { is: { repairLinks: { some: {} } } } },
          { postIntakeRouting: { is: { repairLinks: { some: {} } } } },
        ],
        receivedAt: hasReceivedAt ? { not: null } : null,
      },
      orderBy: hasReceivedAt ? [{ receivedAt: "desc" }, { id: "desc" }] : [{ createdAt: "desc" }, { id: "desc" }],
      take: UNCLASSIFIED_LIMIT + 1,
      select: {
        id: true, inquiryId: true, lineUserId: true, inquiry: { select: { lineUserId: true } },
        direction: true, messageType: true, body: true, receivedAt: true, createdAt: true,
        files: { orderBy: { id: "asc" }, select: { id: true, mimeType: true, width: true, height: true, uploadStatus: true } },
      },
    }))),
    promotion?.inquiry.lineUser.linkedCustomerId === customerId ? db.lineManagerSendOutbox.findMany({
      where: { inquiryId: promotion.inquiryId, sourceRepairId: repairId, status: { notIn: ["CONFIRMED", "CANCELLED"] } }, orderBy: { id: "desc" },
      take: PENDING_OUTBOX_LIMIT,
      select: { id: true, text: true, status: true, approvedAt: true, createdAt: true, sourceRepairId: true },
    }) : Promise.resolve([]),
    promotion?.inquiry.lineUser.linkedCustomerId === customerId ? db.inquiryWatch.findMany({
      where: { inquiryId: promotion.inquiryId }, orderBy: { position: "asc" },
      select: { id: true, position: true, label: true, promotedRepairId: true, promotedRepair: { select: { inquiryNumber: true } } },
    }) : Promise.resolve([]),
  ]);
  // Keep the existing latest-200-by-ID window, then show those source messages in event-time order.
  const eligibleRows = rows.filter((row) => row.lineUserId === row.inquiry.lineUserId && (
    (row.inquiryId === inquiryId && row.classification?.repairLinks.some((link) => link.repairId === repairId)) ||
    (row.postIntakeRouting?.customerId === customerId && row.postIntakeRouting.repairLinks.some((link) => link.repairId === repairId))
  ));
  const messages = eligibleRows.slice(0, MESSAGE_LIMIT).map((row) => ({
    id: row.id, inquiryId: row.inquiryId, direction: row.direction, messageType: row.messageType, body: row.body,
    receivedAt: row.receivedAt, sentAt: row.sentAt, createdAt: row.createdAt, status: row.status,
    files: row.files.map((file) => ({ id: file.id, mimeType: file.mimeType, width: file.width, height: file.height, uploadStatus: file.uploadStatus })),
    classification: row.inquiryId === inquiryId && !row.postIntakeRouting?.repairLinks.some((link) => link.repairId === repairId) && row.classification?.repairLinks.some((link) => link.repairId === repairId)
      ? { scope: row.classification.scope, source: row.classification.source, confidence: row.classification.confidence, confirmedAt: row.classification.confirmedAt, watchIds: row.classification.watchLinks.map((link) => link.inquiryWatchId) } : null,
    editable: row.inquiryId === inquiryId && !row.postIntakeRouting?.repairLinks.some((link) => link.repairId === repairId) && Boolean(row.classification?.repairLinks.some((link) => link.repairId === repairId)),
    relatedRepairIds: [repairId], relatedToCurrentRepair: true,
  })).sort((a, b) => {
    const at = (a.receivedAt ?? a.sentAt ?? a.createdAt).getTime();
    const bt = (b.receivedAt ?? b.sentAt ?? b.createdAt).getTime();
    return at - bt || a.id - b.id;
  });
  const unclassifiedRows = unclassifiedGroups.flat()
    .filter((row) => row.direction === "INBOUND" && row.lineUserId === row.inquiry.lineUserId)
    .sort((a, b) => (b.receivedAt ?? b.createdAt).getTime() - (a.receivedAt ?? a.createdAt).getTime() || b.id - a.id);
  const unclassifiedMessages = unclassifiedRows.slice(0, UNCLASSIFIED_LIMIT).map((row) => ({
    id: row.id, inquiryId: row.inquiryId, messageType: row.messageType, body: row.body,
    receivedAt: row.receivedAt, createdAt: row.createdAt,
    files: row.files.map((file) => ({ id: file.id, mimeType: file.mimeType, width: file.width, height: file.height, uploadStatus: file.uploadStatus })),
  }));
  return {
    available: Boolean(promotion || messages.length), customerId, sourceInquiryId: inquiryId, promotedAt: promotion?.promotedAt ?? null,
    originAiSummary: promotion?.inquiry.conversationSummary?.trim() ? {
      inquiryId: promotion.inquiryId,
      status: promotion.inquiry.status,
      summary: promotion.inquiry.conversationSummary.trim(),
      firstReceivedAt: promotion.inquiry.firstReceivedAt,
      lastReceivedAt: promotion.inquiry.lastReceivedAt,
      analysisCompletedAt: promotion.inquiry.analyses[0]?.completedAt ?? promotion.inquiry.analyses[0]?.createdAt ?? null,
    } : null,
    sendAvailable: Boolean(promotion?.inquiry.lineUser.lineManagerChat),
    mappingVerifiedAt: promotion?.inquiry.lineUser.lineManagerChat?.verifiedAt ?? null,
    messages,
    unclassifiedMessages,
    hasEarlierUnclassifiedMessages: unclassifiedGroups.some((group) => group.length > UNCLASSIFIED_LIMIT) || unclassifiedRows.length > UNCLASSIFIED_LIMIT,
    pendingOutboxes: outboxes.filter((row) => row.sourceRepairId === repairId)
      .sort((a, b) => a.approvedAt.getTime() - b.approvedAt.getTime() || a.id - b.id)
      .map((row) => ({ id: row.id, text: row.text, status: row.status, approvedAt: row.approvedAt, createdAt: row.createdAt, relatedToCurrentRepair: true, relatedRepairIds: [repairId] })),
    siblingRepairs: watches.filter((watch) => watch.promotedRepairId !== null).map((watch) => ({ repairId: watch.promotedRepairId!, position: watch.position, label: watch.label, inquiryNumber: watch.promotedRepair?.inquiryNumber ?? null })),
    watchOptions: watches.map((watch) => ({ id: watch.id, position: watch.position, label: watch.label })),
    hasEarlierMessages: eligibleRows.length > MESSAGE_LIMIT,
  };
}

export function toBrowserRepairLineChat(chat: Awaited<ReturnType<typeof getRepairLineChat>>) {
  return {
    ...chat,
    pendingOutboxes: chat.pendingOutboxes.map((outbox) => ({
      text: outbox.text,
      status: outbox.status,
      approvedAt: outbox.approvedAt,
      createdAt: outbox.createdAt,
      relatedToCurrentRepair: outbox.relatedToCurrentRepair,
      relatedRepairIds: outbox.relatedRepairIds,
    })),
  };
}

export async function createRepairLineReply(db: RepairLineChatDb, repairId: number, rawBody: unknown, createApproved = createApprovedLineManagerSendOutbox) {
  const input = parseInquiryLineReply(rawBody);
  const { promotion } = await origin(db, repairId);
  if (!promotion) throw new InquiryLineChatUnavailableError("Repair has no originating Inquiry");
  const mapping = promotion.inquiry.lineUser.lineManagerChat;
  if (!mapping) throw new InquiryLineChatUnavailableError("Verified LINE Manager destination is not available");
  const outbox = await createApproved(db, { inquiryId: promotion.inquiryId, lineManagerChatId: mapping.id, sourceRepairId: repairId, text: input.text, idempotencyKey: `repair-line-reply:${repairId}:${input.idempotencyKey}` });
  return { id: outbox.id, status: outbox.status, approvedAt: outbox.approvedAt, createdAt: outbox.createdAt };
}
