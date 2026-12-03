import assert from "node:assert/strict";
import test from "node:test";
import { deliveryAmountsWithGoods, goodsAmountsForNotes, invoiceAmountsWithGoods, validateDeliveryGoods } from "./b2b-delivery-goods";
import { buildInvoiceRepairSnapshotData, hasConsistentInvoiceSnapshots } from "./invoice-repair-snapshots";
import { deliveryNoteBreakdown } from "./consolidated-invoice";
import { consolidatedDeliveryNoteRows } from "./consolidated-invoice-publication";
import { summarizeB2BInvoicePreview } from "./b2b-invoice-preview";
import { calculateInvoicePaymentSummary } from "./invoice-payment";
import { lockInvoiceDeliverySelection } from "./invoice-delivery-selection";

test("TD-006 goods and repair amount reconcile on November 30", () => {
  const goods = validateDeliveryGoods([
    { name: "時計用電池 SR621SW", quantity: 1, unit: "シート", unitPrice: 750 },
  ]);
  assert.equal(goods.subtotal, 750);
  const date = new Date("2026-11-29T15:00:00Z");
  const repairs = [...Array<number>(10).fill(9405), 3300].map((unitPrice, index) => ({
    id: index + 1, inquiryNumber: index === 10 ? "T-043" : `T-${index + 1}`, deliveryNoteId: 6,
    deliveryNote: { id: 6, customerId: 7, slipNumber: "TD-006", issuedDate: date, shippingFee: 0, pricingTaxMode: "INCLUSIVE", goodsSubtotalAmount: 750 },
    deliveryDateActual: null, estimate: { pricingTaxMode: "INCLUSIVE", items: [{ unitPrice, quantity: 1 }] },
  }));
  assert.deepEqual(goodsAmountsForNotes(repairs), { subtotal: 750, tax: 75 });
  const repairGross = repairs.reduce((sum, repair) => sum + repair.estimate.items[0].unitPrice, 0);
  assert.equal(repairGross, 97350);
  const snapshots = buildInvoiceRepairSnapshotData(repairs, "INCLUSIVE");
  assert.deepEqual(snapshots.flatMap(row => row.goodsSubtotalAmount ?? []), [750]);
  const amounts = invoiceAmountsWithGoods(repairGross, 750, 0, "INCLUSIVE", 0);
  assert.equal(amounts.grossTotalAmount, 98175);
  assert.equal(deliveryAmountsWithGoods(repairGross, 750, 0, "INCLUSIVE").grossTotalAmount, 98175);
  assert.equal(hasConsistentInvoiceSnapshots({ ...amounts, pricingTaxMode: "INCLUSIVE", repairSnapshots: snapshots }), true);
  const preview = repairs.map(repair => ({ subtotal: repair.estimate.items[0].unitPrice,
    deliveryNoteId: 6, shippingFee: 0, goodsSubtotalAmount: 750, deliveryRepairCount: 11, pricingTaxMode: "INCLUSIVE" }));
  assert.equal(summarizeB2BInvoicePreview(preview).total, 98175);
  assert.equal(summarizeB2BInvoicePreview(preview.slice(1)).total, null);
  assert.equal(hasConsistentInvoiceSnapshots({ ...amounts, pricingTaxMode: "INCLUSIVE",
    repairSnapshots: snapshots.map((row, index) => index === 1 ? { ...row, goodsSubtotalAmount: 750 } : row) }), false);
  const notes = deliveryNoteBreakdown(snapshots, true);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].repairCount, 11);
  assert.equal(notes[0].subtotalAmount, 89250);
  const other = invoiceAmountsWithGoods(100, 0, 0, "EXCLUSIVE", 0);
  const rows = consolidatedDeliveryNoteRows({ grossTotalAmount: 98285, sources: [
    { ...amounts, deliveryNotes: notes },
    { ...other, deliveryNotes: [{ slipNumber: "KD-001", issuedDate: date, repairCount: 1, subtotalAmount: 100 }] },
  ] });
  assert.deepEqual(rows.map(row => [row.slipNumber, row.date, row.repairCount, row.grossAmount]),
    [["TD-006", "2026-11-30", 11, 98175], ["KD-001", "2026-11-30", 1, 110]]);
});

test("repair-only and multi-item goods preserve one-note accounting", () => {
  assert.equal(invoiceAmountsWithGoods(10000, 0, 800, "EXCLUSIVE", 0).grossTotalAmount, 11800);
  assert.equal(validateDeliveryGoods([{ name: "A", quantity: 2, unit: "個", unitPrice: 500 }, { name: "B", quantity: 3, unit: "枚", unitPrice: 250 }]).subtotal, 1750);
  assert.equal(invoiceAmountsWithGoods(10000, 1750, 800, "EXCLUSIVE", 300).grossTotalAmount, 13337);
  const goodsAndShipping = invoiceAmountsWithGoods(10000, 1750, 800, "EXCLUSIVE", 0);
  assert.deepEqual([goodsAndShipping.discountBasisAmount, goodsAndShipping.taxAmount, goodsAndShipping.shippingFeeAmount, goodsAndShipping.grossTotalAmount], [11750, 1175, 800, 13725]);
  const twoNotes = [1, 2].map(id => ({ deliveryNoteId: id, deliveryNote: { goodsSubtotalAmount: 5 } }));
  assert.deepEqual(goodsAmountsForNotes(twoNotes), { subtotal: 10, tax: 0 });
  assert.equal(invoiceAmountsWithGoods(11000, 10, 0, "INCLUSIVE", 0, 0).grossTotalAmount, 11010);
});

test("tax rounds once per exclusive document and inclusive zero discount preserves the issued goods tax", () => {
  assert.equal(deliveryAmountsWithGoods(5, 5, 0, "EXCLUSIVE").grossTotalAmount, 11);
  const exclusive = invoiceAmountsWithGoods(5, 5, 0, "EXCLUSIVE", 0);
  assert.equal(exclusive.grossTotalAmount, 11);
  // Two notes with 5 yen net each have zero tax separately. One exclusive invoice rounds the combined basis.
  assert.equal(deliveryAmountsWithGoods(2, 3, 0, "EXCLUSIVE").grossTotalAmount +
    deliveryAmountsWithGoods(3, 2, 0, "EXCLUSIVE").grossTotalAmount, 10);
  assert.equal(summarizeB2BInvoicePreview([
    { subtotal: 2, deliveryNoteId: 1, shippingFee: 0, goodsSubtotalAmount: 3 },
    { subtotal: 3, deliveryNoteId: 2, shippingFee: 0, goodsSubtotalAmount: 2 },
  ]).total, 11);
  const tinyInclusive = [1, 2].map(id => ({
    id, inquiryNumber: String(id), deliveryNoteId: id, deliveryDateActual: null,
    deliveryNote: { slipNumber: String(id), issuedDate: new Date(0), shippingFee: 0, goodsSubtotalAmount: 5 },
    estimate: { pricingTaxMode: "INCLUSIVE", items: [{ unitPrice: id === 1 ? 10 : 1, quantity: 1 }] },
  }));
  const amounts = invoiceAmountsWithGoods(11, 10, 0, "INCLUSIVE", 100, 0);
  assert.equal(amounts.discountAmount, 0);
  assert.equal(amounts.grossTotalAmount, 21);
  assert.equal(hasConsistentInvoiceSnapshots({ ...amounts, pricingTaxMode: "INCLUSIVE",
    repairSnapshots: buildInvoiceRepairSnapshotData(tinyInclusive, "INCLUSIVE") }), true);

  const discounted = invoiceAmountsWithGoods(11000, 1005, 800, "INCLUSIVE", 300);
  assert.deepEqual([discounted.discountBasisAmount, discounted.discountAmount, discounted.taxAmount,
    discounted.shippingFeeAmount, discounted.grossTotalAmount], [11005, 330, 1067, 800, 12542]);
  const payment = calculateInvoicePaymentSummary(discounted, [], [{ status: "ACTIVE", amount: 500 }, { status: "VOID", amount: 300 }]);
  assert.equal(payment.outstandingBalance, 12042);
  assert.throws(() => calculateInvoicePaymentSummary(discounted, [], [{ status: "ACTIVE", amount: 12543 }]));
  assert.throws(() => deliveryAmountsWithGoods(2147483646, 1, 1, "INCLUSIVE"));
});

test("issue checks locked note membership and rejects competing claims", async () => {
  const note = { id: 6, customerId: 7, slipNumber: "TD-006", issuedDate: new Date(0),
    shippingFee: 0, goodsSubtotalAmount: 750, pricingTaxMode: "EXCLUSIVE" };
  const selected = { id: 1, inquiryNumber: "T-043", deliveryDateActual: null, deliveryNoteId: 6, deliveryNote: note, estimate: null };
  const unbilled = { id: 1, customerId: 7, invoiceId: null, deliveryNoteId: 6 };
  function lockedDb(rows: Array<typeof unbilled | (Omit<typeof unbilled, "invoiceId"> & { invoiceId: number })>, latestNote = note) {
    const tables: string[] = [];
    const tx = {
      $queryRaw: async (sql: TemplateStringsArray) => {
        const table = sql.join("").includes('FROM "DeliveryNote"') ? "DeliveryNote" : "Repair";
        tables.push(table);
        return table === "DeliveryNote" ? [latestNote] : rows;
      },
      repair: { findMany: async () => [selected] },
    } as unknown as Parameters<typeof lockInvoiceDeliverySelection>[0];
    return { tx, tables };
  }
  const ready = lockedDb([unbilled]);
  await lockInvoiceDeliverySelection(ready.tx, 7, [selected]);
  assert.deepEqual(ready.tables, ["DeliveryNote", "Repair"]);
  await assert.rejects(lockInvoiceDeliverySelection(lockedDb([unbilled, { ...unbilled, id: 2 }]).tx, 7, [selected]), /全件選択/);
  await assert.rejects(lockInvoiceDeliverySelection(lockedDb([{ ...unbilled, invoiceId: 9 }]).tx, 7, [selected]), /変更されました/);
  await assert.rejects(lockInvoiceDeliverySelection(lockedDb([{ ...unbilled, deliveryNoteId: 8 }]).tx, 7, [selected]), /変更されました/);
  await assert.rejects(lockInvoiceDeliverySelection(lockedDb([unbilled], { ...note, shippingFee: 800 }).tx, 7, [selected]), /納品書が変更/);
});

test("invalid goods reject before persistence", () => {
  for (const row of [
    { name: "", quantity: 1, unit: "個", unitPrice: 100 },
    { name: "A", quantity: 0, unit: "個", unitPrice: 100 },
    { name: "A", quantity: 1.5, unit: "個", unitPrice: 100 },
    { name: "A", quantity: 1, unit: "", unitPrice: 100 },
    { name: "A", quantity: 1, unit: "個", unitPrice: 0 },
    { name: "A", quantity: 2, unit: "個", unitPrice: 2147483647 },
  ]) assert.throws(() => validateDeliveryGoods([row]));
  assert.throws(() => validateDeliveryGoods(Array.from({ length: 31 }, () => ({ name: "A", quantity: 1, unit: "個", unitPrice: 1 }))));
});
