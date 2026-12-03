import { type PricingTaxMode } from "./pricing-tax";
import { invoiceAmountsWithGoods } from "./b2b-delivery-goods";
export type B2BInvoicePreviewRow = { subtotal: number; deliveryNoteId: number | null; shippingFee: number | null; goodsSubtotalAmount?: number; deliveryRepairCount?: number; pricingTaxMode?: string };

export const fullGoodsNoteSelectionMessage = "物品付き納品書は、同じ納品書の修理案件を全件選択してください";

export function incompleteGoodsNoteIds(rows: readonly B2BInvoicePreviewRow[]) {
  const notes = new Map<number, { selected: number; expected: number }>();
  for (const row of rows) {
    if (row.deliveryNoteId == null || !row.goodsSubtotalAmount || row.deliveryRepairCount == null) continue;
    const note = notes.get(row.deliveryNoteId) ?? { selected: 0, expected: row.deliveryRepairCount };
    note.selected++;
    notes.set(row.deliveryNoteId, note);
  }
  return [...notes].filter(([, note]) => note.selected !== note.expected).map(([id]) => id);
}

export function summarizeB2BInvoicePreview(rows: readonly B2BInvoicePreviewRow[], rateBps = 0) {
  const subtotal = rows.reduce((sum, row) => sum + row.subtotal, 0);
  const modes = new Set(rows.map(row => row.pricingTaxMode ?? "EXCLUSIVE"));
  if (modes.size > 1) throw new Error("税表示方式が異なる見積は同じ請求書にまとめられません");
  const mode = ([...modes][0] ?? "EXCLUSIVE") as PricingTaxMode;
  const fees = new Map<number, number | null>();
  const goods = new Map<number, number>();
  for (const row of rows) {
    if (row.deliveryNoteId === null) continue;
    if (fees.has(row.deliveryNoteId) && fees.get(row.deliveryNoteId) !== row.shippingFee) {
      throw new Error("同じ納品書の送料が一致しません。再読み込みしてください");
    }
    fees.set(row.deliveryNoteId, row.shippingFee);
    if (goods.has(row.deliveryNoteId) && goods.get(row.deliveryNoteId) !== (row.goodsSubtotalAmount ?? 0)) throw new Error("同じ納品書の物品金額が一致しません");
    goods.set(row.deliveryNoteId, row.goodsSubtotalAmount ?? 0);
  }
  const unconfirmedNoteIds = [...fees].filter(([, fee]) => fee === null).map(([id]) => id);
  const shippingFeeAmount = [...fees.values()].reduce<number>((sum, fee) => sum + (fee ?? 0), 0);
  const goodsSubtotal = [...goods.values()].reduce((sum, value) => sum + value, 0);
  const goodsTax = [...goods.values()].reduce((sum, value) => sum + Math.floor(value / 10), 0);
  const discounted = invoiceAmountsWithGoods(subtotal, goodsSubtotal, shippingFeeAmount, mode, rateBps, goodsTax);
  return { subtotal, ...(goodsSubtotal > 0 ? { goodsSubtotal } : {}), discountBasisAmount: discounted.discountBasisAmount, discountAmount: discounted.discountAmount,
    netSubtotal: discounted.totalAmount, tax: discounted.taxAmount, shippingFeeAmount,
    total: unconfirmedNoteIds.length || incompleteGoodsNoteIds(rows).length ? null : discounted.grossTotalAmount,
    unconfirmedNoteIds };
}
