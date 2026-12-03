import { Prisma } from "@prisma/client";
import { calculateInvoiceRepairSubtotal, type InvoiceRepairSnapshotInput } from "./invoice-repair-snapshots";
import { fullGoodsNoteSelectionMessage } from "./b2b-invoice-preview";
import { sumCustomerLines } from "./pricing-tax";

type InvoiceNote = { id: number; customerId: number; issuedDate: Date; shippingFee: number | null;
  pricingTaxMode: string; goodsSubtotalAmount: number; slipNumber: string };
type InvoiceRepair = InvoiceRepairSnapshotInput & { deliveryNote: InvoiceNote | null };

export async function lockInvoiceDeliverySelection(tx: Prisma.TransactionClient, customerId: number, repairs: readonly InvoiceRepair[]) {
  const notes = [...new Map(repairs.flatMap(repair => repair.deliveryNote ? [[repair.deliveryNote.id, repair.deliveryNote] as const] : [])).values()].sort((a, b) => a.id - b.id);
  for (const note of notes) {
    const [locked] = await tx.$queryRaw<InvoiceNote[]>`
      SELECT "id", "customerId", "issuedDate", "shippingFee", "pricingTaxMode", "goodsSubtotalAmount", "slipNumber"
      FROM "DeliveryNote" WHERE "id" = ${note.id} FOR UPDATE`;
    if (!locked || locked.customerId !== note.customerId || locked.issuedDate.getTime() !== note.issuedDate.getTime()
      || locked.shippingFee !== note.shippingFee || locked.goodsSubtotalAmount !== note.goodsSubtotalAmount
      || locked.pricingTaxMode !== note.pricingTaxMode || locked.slipNumber !== note.slipNumber) {
      throw new Error("納品書が変更されました。再読み込みしてください");
    }
  }
  const goodsNoteIds = notes.filter(note => note.goodsSubtotalAmount > 0).map(note => note.id);
  const selected = new Map(repairs.map(repair => [repair.id, repair]));
  const goodsMembership = goodsNoteIds.length ? Prisma.sql`OR "deliveryNoteId" IN (${Prisma.join(goodsNoteIds)})` : Prisma.empty;
  // Lock notes first, then all selected repairs and every current member of a goods note.
  const lockedRepairs = await tx.$queryRaw<{ id: number; customerId: number; invoiceId: number | null; deliveryNoteId: number | null }[]>`
    SELECT "id", "customerId", "invoiceId", "deliveryNoteId" FROM "Repair"
    WHERE "id" IN (${Prisma.join(repairs.map(repair => repair.id))}) ${goodsMembership}
    ORDER BY "id" FOR UPDATE`;
  if (lockedRepairs.some(repair => !selected.has(repair.id))) throw new Error(fullGoodsNoteSelectionMessage);
  if (lockedRepairs.length !== repairs.length || lockedRepairs.some(repair => repair.customerId !== customerId
    || repair.invoiceId !== null || repair.deliveryNoteId !== selected.get(repair.id)?.deliveryNoteId)) {
    throw new Error("請求対象が変更されました。再読み込みしてください");
  }
  if (goodsNoteIds.length) {
    const fresh = await tx.repair.findMany({ where: { id: { in: [...selected.keys()] } }, select: {
      id: true,
      estimate: { select: { pricingTaxMode: true, items: { select: { unitPrice: true, quantity: true } } } },
    } });
    if (fresh.length !== repairs.length || fresh.some(repair => {
      const before = selected.get(repair.id)!;
      return repair.estimate?.pricingTaxMode !== before.estimate?.pricingTaxMode
        || sumCustomerLines(repair.estimate?.items ?? []) !== calculateInvoiceRepairSubtotal(before);
    })) throw new Error("修理金額が変更されました。再読み込みしてください");
  }
}
