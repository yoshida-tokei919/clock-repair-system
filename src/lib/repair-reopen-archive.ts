import type { Prisma, PrismaClient } from "@prisma/client";
import { parseReopenEvent, REOPEN_EVENT_PREFIX } from "@/lib/repair-reopen-event";

/** A group document may contain repairs with different reopen histories. */
export async function isRepairEstimateDocumentArchived(db: PrismaClient | Prisma.TransactionClient, repairId: number, documentId: number) {
  const events = await db.repairStatusLog.findMany({
    where: { repairId, status: { startsWith: REOPEN_EVENT_PREFIX, contains: `:${documentId}:` } },
    select: { status: true },
  });
  return events.some(row => {
    const event = parseReopenEvent(row.status);
    return event?.oldDocumentId === documentId && event.mode !== "issued";
  });
}
