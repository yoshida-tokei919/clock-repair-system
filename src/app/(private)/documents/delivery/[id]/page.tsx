import { prisma } from "@/lib/prisma";
import { notFound } from "next/navigation";
import { DeliveryPDFClientLoader } from "@/components/pdf/DeliveryPDFClientLoader";
import { formatPartDisplay } from "@/lib/formatPartDisplay";
import { IssuedDateEditor } from "@/components/documents/IssuedDateEditor";
import { displayIssuedDate, formatIssuedDate } from "@/lib/document-issued-date";
import { DeliveryShippingEditor } from "@/components/documents/DeliveryShippingEditor";
import { sumCustomerLines } from "@/lib/pricing-tax";
import { HistoricalRefundPanel } from "@/components/documents/HistoricalRefundPanel";
import { deliveryAmountsWithGoods, validateDeliveryGoods } from "@/lib/b2b-delivery-goods";

export const dynamic = "force-dynamic";

export default async function DeliveryDocumentPage({ params }: { params: Promise<{ id: string }> }) {
    const id = parseInt((await params).id);
    if (isNaN(id)) return notFound();

    const note = await prisma.deliveryNote.findUnique({
        where: { id },
        include: {
            customer: true,
            historicalRefunds: { include: { repair: { select: { inquiryNumber: true } },
                allocations: { select: { amount: true, status: true } } } },
            repairs: {
                include: {
                    watch: { include: { brand: true, model: true, reference: true, caseReference: true } },
                    estimate: { include: { items: { include: { partsMaster: { select: { grade: true, notes2: true } } } } } }
                }
            }
        }
    });

    if (!note) return notFound();
    let goods: ReturnType<typeof validateDeliveryGoods>;
    try { goods = validateDeliveryGoods(note.goodsItems); } catch { return <div className="p-6 text-red-700">保存済み物品明細を確認できません。</div>; }
    if (goods.subtotal !== note.goodsSubtotalAmount || (note.customer.type !== "business" && goods.items.length > 0)) return <div className="p-6 text-red-700">保存済み物品金額が一致しません。</div>;
    const currentLineSum = sumCustomerLines(note.repairs.flatMap(repair => repair.estimate?.items ?? []));
    const issuedLineSum = note.totalAmount + (note.pricingTaxMode === "INCLUSIVE" ? note.taxAmount : 0);
    let amountsMatch = currentLineSum === issuedLineSum;
    if (goods.items.length > 0) {
        try {
            if (note.pricingTaxMode !== "INCLUSIVE" && note.pricingTaxMode !== "EXCLUSIVE") throw new Error("税表示方式を確認してください");
            const amounts = deliveryAmountsWithGoods(currentLineSum, goods.subtotal, note.shippingFee ?? 0, note.pricingTaxMode);
            amountsMatch = amounts.totalAmount === note.totalAmount && amounts.taxAmount === note.taxAmount;
        } catch {
            amountsMatch = false;
        }
    }
    if (!amountsMatch) {
        return <div className="p-6 text-red-700">発行時の納品額と現在の明細が一致しません。保存済み帳票を確認してください。</div>;
    }
    const [snapshotCount, linkedCount] = await Promise.all([
        prisma.invoiceRepairSnapshot.count({ where: { deliveryNoteId: id } }),
        prisma.repair.count({ where: { deliveryNoteId: id, invoiceId: { not: null } } }),
    ]);

    // Transform to props expected by DeliveryDocument
    // We need to map DB structure to PDF props

    const jobs = note.repairs.map(repair => {
        const estimateItems = repair.estimate?.items || [];

        return {
            inquiryNumber: repair.inquiryNumber,
            partnerRef: repair.partnerRef || undefined,
            endUserName: (repair as any).endUserName || undefined,
            watch: {
                brand: repair.watch.brand?.name || "",
                timepieceType: repair.watch.timepieceType,
                timepieceTypeLabel: repair.watch.timepieceTypeLabel,
                model: repair.watch.model?.name || "",
                ref: repair.watch.reference?.name || "",
                caseRef: repair.watch.caseReference?.name || "",
                serial: repair.watch.serialNumber || ""
            },
            items: estimateItems.map(i => ({
                name: i.itemName,
                price: i.unitPrice,
                quantity: i.quantity,
                type: i.type,
                grade: i.partsMaster?.grade ?? undefined,
                note2: i.partsMaster?.notes2 ?? undefined,
                displayName: i.type === 'part'
                    ? formatPartDisplay({ name: i.itemName, grade: i.partsMaster?.grade, note2: i.partsMaster?.notes2 })
                    : i.itemName,
            }))
        };
    });

    const pdfData = {
        deliveryNumber: note.slipNumber,
        date: displayIssuedDate(note.issuedDate),
        customer: {
            name: note.customer.name,
            type: note.customer.type as "business" | "individual",
            address: note.customer.address || undefined
        },
        jobs: jobs,
        goodsItems: goods.items,
        goodsSubtotalAmount: goods.subtotal,
        taxRate: 0.1,
        pricingTaxMode: note.pricingTaxMode,
        subtotalAmount: note.totalAmount,
        taxAmount: note.taxAmount,
        shippingFee: note.shippingFee ?? 0,
        historicalRefunds: note.customer.type === "business" ? note.historicalRefunds.map(refund => ({
            inquiryNumber: refund.repair.inquiryNumber, originalSaleReference: refund.originalSaleReference,
            amount: refund.amount, method: refund.method, status: refund.status, taxStatus: refund.taxStatus, reason: refund.reason,
        })) : [],
    };

    return <div><div className="bg-white px-6 py-2"><IssuedDateEditor type="delivery" id={note.id} issuedDate={formatIssuedDate(note.issuedDate)} />
        <DeliveryShippingEditor id={note.id} carrierCode={note.shippingCarrierCode} size={note.shippingSize} calculatedFee={note.shippingCalculatedFee} fee={note.shippingFee} locked={snapshotCount > 0 || linkedCount > 0} /></div>
        {note.customer.type === "business" && <HistoricalRefundPanel noteId={note.id} repairs={note.repairs.map(repair => ({
            id: repair.id, inquiryNumber: repair.inquiryNumber,
            refund: note.historicalRefunds.find(refund => refund.repairId === repair.id),
        }))} />}
        <DeliveryPDFClientLoader data={pdfData} allowFixedPrint={note.customer.type === "business"} /></div>;
}
