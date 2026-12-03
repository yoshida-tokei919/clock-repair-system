"use client";

import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { formatIssuedDate } from "@/lib/document-issued-date";
import { DeliveryShippingFields, emptyShippingForm, shippingInputFromForm, type ShippingForm } from "./DeliveryShippingFields";
import { validateDeliveryShipping, type DeliveryShippingInput } from "@/lib/delivery-shipping";
import { customerDefaultShippingInput, type CustomerDefaultShipping } from "@/lib/customer-default-shipping";
import { deliveryAmountsWithGoods, validateDeliveryGoods, type DeliveryGoodsItem } from "@/lib/b2b-delivery-goods";
import type { PricingTaxMode } from "@/lib/pricing-tax";

export function DeliveryIssueDialog({ open, busy, onClose, onConfirm, customerType, customerDefault, repairs }: {
  open: boolean; busy: boolean; onClose: () => void;
  onConfirm: (date: string, shipping: DeliveryShippingInput, goods: DeliveryGoodsItem[]) => void;
  customerType: string | null; customerDefault: CustomerDefaultShipping | null;
  repairs: { lineSum: number; mode: PricingTaxMode; canAddGoods: boolean } | null;
}) {
  const [date, setDate] = useState("");
  const [goods, setGoods] = useState<{ name: string; quantity: string; unit: string; unitPrice: string }[]>([]);
  const [form, setForm] = useState<ShippingForm>(emptyShippingForm);
  useEffect(() => { if (open) {
    setGoods([]);
    setDate(formatIssuedDate(new Date()));
    try {
      const shipping = customerDefaultShippingInput(customerType ?? "", customerDefault);
      setForm(shipping ? { mode: "SHIPPING", method: shipping.shippingCarrierCode as ShippingForm["method"],
        size: String(shipping.shippingSize), fee: String(shipping.shippingFee) } : emptyShippingForm);
    } catch { setForm(emptyShippingForm); }
  } }, [open, customerType, customerDefault]);
  const parsedGoods = goods.map(row => ({ name: row.name, quantity: Number(row.quantity), unit: row.unit, unitPrice: Number(row.unitPrice) }));
  let goodsSubtotal: number | null = null;
  try { goodsSubtotal = validateDeliveryGoods(parsedGoods).subtotal; } catch { /* Show input error and disable issue. */ }
  const shippingInput = shippingInputFromForm(form);
  let gross: number | null = null;
  let totalError = "";
  if (open && repairs && goodsSubtotal !== null && form.mode) {
    try {
      const shipping = validateDeliveryShipping(shippingInput);
      gross = deliveryAmountsWithGoods(repairs.lineSum, goodsSubtotal, shipping.shippingFee, repairs.mode).grossTotalAmount;
    } catch (error) {
      totalError = error instanceof Error ? error.message : "納品金額を確認してください";
    }
  }
  const valid = !!date && gross !== null;
  return <Dialog open={open} onOpenChange={value => { if (!value && !busy) onClose(); }}><DialogContent className="max-h-[85vh] overflow-y-auto">
    <DialogHeader><DialogTitle>納品書の発行日と送料を確定</DialogTitle></DialogHeader>
    <label className="text-sm">発行日（日本時間）<input type="date" className="mt-1 block rounded border p-2" value={date} onChange={event => setDate(event.target.value)} /></label>
    <DeliveryShippingFields form={form} onChange={setForm} />
    {customerType === "business" && repairs?.canAddGoods && <section className="space-y-2 border-t pt-3 text-sm">
      <Button type="button" variant="outline" disabled={busy || goods.length >= 30} onClick={() => setGoods(rows => [...rows, { name: "", quantity: "1", unit: "", unitPrice: "" }])}>＋ 物品を追加</Button>
      {goods.map((row, index) => <div key={index} className="grid grid-cols-5 gap-2 rounded border p-2">
        <input aria-label={`物品${index + 1} 品名`} placeholder="品名" className="col-span-2 rounded border p-1" value={row.name} onChange={event => setGoods(rows => rows.map((item, i) => i === index ? { ...item, name: event.target.value } : item))} />
        <input aria-label={`物品${index + 1} 数量`} placeholder="数量" type="number" min="1" step="1" className="w-full rounded border p-1" value={row.quantity} onChange={event => setGoods(rows => rows.map((item, i) => i === index ? { ...item, quantity: event.target.value } : item))} />
        <input aria-label={`物品${index + 1} 単位`} placeholder="単位" className="w-full rounded border p-1" value={row.unit} onChange={event => setGoods(rows => rows.map((item, i) => i === index ? { ...item, unit: event.target.value } : item))} />
        <input aria-label={`物品${index + 1} 税抜単価`} placeholder="税抜単価" type="number" min="1" step="1" className="w-full rounded border p-1" value={row.unitPrice} onChange={event => setGoods(rows => rows.map((item, i) => i === index ? { ...item, unitPrice: event.target.value } : item))} />
        <button type="button" className="text-red-700 underline" onClick={() => setGoods(rows => rows.filter((_, i) => i !== index))}>削除</button>
      </div>)}
      {goods.length > 0 && <p>物品の税抜小計 {goodsSubtotal === null ? "入力を確認してください" : `¥${goodsSubtotal.toLocaleString()}`}</p>}
    </section>}
    {customerType === "business" && <p className="text-sm font-semibold" aria-live="polite">納品書合計（税込・送料込） {gross === null ? "未確定" : `¥${gross.toLocaleString()}`}</p>}
    {!repairs && <p className="text-sm text-red-700">修理金額と税表示方式を確認してください。</p>}
    {totalError && <p className="text-sm text-red-700">{totalError}</p>}
    <DialogFooter><Button variant="outline" onClick={onClose} disabled={busy}>キャンセル</Button><Button onClick={() => onConfirm(date, shippingInput, parsedGoods)} disabled={busy || !valid}>この内容で発行</Button></DialogFooter>
  </DialogContent></Dialog>;
}
