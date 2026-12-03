import { assertYen, calculateTaxableAmounts, multiplyYen, type PricingTaxMode } from "./pricing-tax";
import { invoiceAmountsWithDiscount, parseDiscountBps } from "./b2b-invoice-discount";

export type DeliveryGoodsItem = { name: string; quantity: number; unit: string; unitPrice: number };

export function validateDeliveryGoods(value: unknown): { items: DeliveryGoodsItem[]; subtotal: number } {
  if (!Array.isArray(value) || value.length > 30) throw new Error("物品は30行以内で入力してください");
  let subtotal = 0;
  const items = value.map((raw: unknown) => {
    if (!raw || typeof raw !== "object") throw new Error("物品の入力を確認してください");
    const row = raw as Record<string, unknown>;
    const name = typeof row.name === "string" ? row.name.trim() : "";
    const unit = typeof row.unit === "string" ? row.unit.trim() : "";
    if (!name || name.length > 120 || !unit || unit.length > 20 || /[\r\n\x00-\x1f]/.test(name + unit)) {
      throw new Error("物品の品名・単位を確認してください");
    }
    if (typeof row.quantity !== "number" || typeof row.unitPrice !== "number" || row.unitPrice <= 0) {
      throw new Error("物品の数量・税抜単価を確認してください");
    }
    const amount = multiplyYen(row.unitPrice, row.quantity);
    subtotal = assertYen(subtotal + amount);
    return { name, quantity: row.quantity, unit, unitPrice: row.unitPrice };
  });
  return { items, subtotal };
}

export function goodsAmountsForNotes(repairs: readonly { deliveryNoteId: number | null; deliveryNote: { goodsSubtotalAmount: number } | null }[]) {
  const notes = new Map<number, number>();
  for (const repair of repairs) {
    if (repair.deliveryNoteId == null || !repair.deliveryNote) continue;
    const amount = assertYen(repair.deliveryNote.goodsSubtotalAmount);
    if (notes.has(repair.deliveryNoteId) && notes.get(repair.deliveryNoteId) !== amount) throw new Error("納品書の物品金額が一致しません");
    notes.set(repair.deliveryNoteId, amount);
  }
  const values = [...notes.values()];
  return {
    subtotal: assertYen(values.reduce((sum, value) => sum + value, 0)),
    tax: values.reduce((sum, value) => sum + Math.floor(value / 10), 0),
  };
}

export function deliveryAmountsWithGoods(repairLineSum: number, goodsSubtotal: number, shipping: number, mode: PricingTaxMode) {
  assertYen(repairLineSum);
  assertYen(goodsSubtotal);
  assertYen(shipping);
  const taxable = calculateTaxableAmounts(mode === "EXCLUSIVE" ? assertYen(repairLineSum + goodsSubtotal) : repairLineSum, mode);
  const totalAmount = mode === "EXCLUSIVE" ? taxable.totalAmount : assertYen(taxable.totalAmount + goodsSubtotal);
  const taxAmount = mode === "EXCLUSIVE" ? taxable.taxAmount : taxable.taxAmount + Math.floor(goodsSubtotal / 10);
  return { totalAmount, taxAmount, grossTotalAmount: assertYen(totalAmount + taxAmount + shipping) };
}

export function invoiceAmountsWithGoods(repairLineSum: number, goodsSubtotal: number, shipping: number,
  mode: PricingTaxMode, rateBps: number, goodsTaxAmount = Math.floor(goodsSubtotal / 10)) {
  if (mode === "EXCLUSIVE" || goodsSubtotal === 0) {
    return invoiceAmountsWithDiscount(assertYen(assertYen(repairLineSum) + assertYen(goodsSubtotal)), shipping, mode, rateBps);
  }
  const repair = calculateTaxableAmounts(repairLineSum, "INCLUSIVE");
  const basis = assertYen(repair.totalAmount + assertYen(goodsSubtotal));
  parseDiscountBps(rateBps);
  // Inclusive repairs retain their original gross when no yen is discounted.
  // In that case goods tax is floored once per delivery note and summed for the invoice.
  if (BigInt(basis) * BigInt(rateBps) < BigInt(10000)) {
    const taxAmount = assertYen(repair.taxAmount + assertYen(goodsTaxAmount));
    return { totalAmount: basis, discountBasisAmount: basis, discountRateBps: rateBps, discountAmount: 0,
      taxAmount, shippingFeeAmount: assertYen(shipping), grossTotalAmount: assertYen(basis + taxAmount + shipping) };
  }
  return invoiceAmountsWithDiscount(basis, shipping, "EXCLUSIVE", rateBps);
}
