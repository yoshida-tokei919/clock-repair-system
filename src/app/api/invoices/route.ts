import { requireAdminApi } from "@/lib/admin-api-auth";
import { NextRequest, NextResponse } from "next/server";
import {
    buildInvoiceRepairSnapshotData,
    calculateIssuedInvoiceAmounts,
    calculateInvoiceRepairSubtotal,
    aggregateDeliveryShipping,
} from "@/lib/invoice-repair-snapshots";
import { getB2CPaymentDueDate, getNextB2CInvoiceNumberForTransaction } from "@/lib/invoice-numbering";
import { calculateInvoicePaymentSummary } from "@/lib/invoice-payment";
import { prisma } from "@/lib/prisma";
import { applyPrepaymentAllocations, type RequestedAllocation } from "@/lib/prepayment-allocation";
import { b2bPaymentDueDate, billingMonthBounds, isB2BBillingRepairEligible, parseBillingMonth } from "@/lib/b2b-billing-month";
import { resolveIssuedDate } from "@/lib/document-issued-date";
import { nextB2BSourceInvoiceNumber, resolveInvoiceRecipientForIssue } from "@/lib/invoice-recipient";
import { commonEstimateMode } from "@/lib/pricing-tax";
import { resolveDiscountBps, parseDiscountBps } from "@/lib/b2b-invoice-discount";
import { allocateHistoricalRefunds, historicalRefundAllocationSelect } from "@/lib/b2b-historical-refund-allocation";
import { goodsAmountsForNotes, invoiceAmountsWithGoods } from "@/lib/b2b-delivery-goods";
import { lockInvoiceDeliverySelection } from "@/lib/invoice-delivery-selection";

// GET /api/invoices — 請求書一覧
export async function GET() {
    const unauthorized = await requireAdminApi();
    if (unauthorized) return unauthorized;
    const invoices = await prisma.invoice.findMany({
        where: { status: { not: "correction_preparing" } },
        orderBy: { issuedDate: "desc" },
        include: {
            customer: { select: { id: true, name: true, companyName: true, type: true } },
            billingCustomer: { select: { id: true, name: true, companyName: true } },
            repairs: { select: { id: true } },
            paymentAllocations: {
                select: {
                    allocatedAmount: true,
                    releases: { select: { amount: true } },
                    payment: {
                        select: {
                            kind: true,
                            status: true,
                            refunds: { select: { amount: true, status: true } },
                        },
                    },
                },
            },
            historicalRefundAllocations: { select: historicalRefundAllocationSelect },
        },
    });

    return NextResponse.json(invoices.map((invoice) => {
        const responseInvoice = {
            ...invoice,
            paymentAllocations: invoice.paymentAllocations.map((allocation) => ({
                allocatedAmount: allocation.allocatedAmount,
                payment: { status: allocation.payment.status },
            })),
        };
        if (invoice.customer.type !== "individual") {
            const summary = calculateInvoicePaymentSummary(invoice, invoice.paymentAllocations, invoice.historicalRefundAllocations);
            return { ...responseInvoice, refundCreditAmount: summary.refundCreditAmount,
                outstandingBalance: summary.outstandingBalance };
        }

        const paymentSummary = calculateInvoicePaymentSummary(invoice, invoice.paymentAllocations);
        const paymentStatus = invoice.status === "void" || invoice.status === "canceled"
            ? "void"
            : paymentSummary.outstandingBalance <= 0
                ? "paid"
                : invoice.paymentAllocations.some(({ payment }) =>
                    payment.status === "PENDING" || payment.refunds.some(refund => refund.status === "PENDING"))
                    ? "pending"
                    : "unpaid";

        return { ...responseInvoice, paymentStatus };
    }));
}

// POST /api/invoices — 新規請求書作成（月次合算）
export async function POST(req: NextRequest) {
    const unauthorized = await requireAdminApi();
    if (unauthorized) return unauthorized;
    const body = await req.json();
    const { customerId, repairIds, billingMonth, issuedDate: issueDate, allocations = [], discountRateBps } = body as {
        customerId: number;
        repairIds: number[];
        billingMonth?: string;
        issuedDate?: string;
        allocations?: RequestedAllocation[];
        discountRateBps?: number;
    };
    let issuedDate: Date;
    try { issuedDate = resolveIssuedDate(issueDate); }
    catch { return NextResponse.json({ error: "有効な発行日を指定してください" }, { status: 400 }); }

    if (!customerId || !repairIds?.length) {
        return NextResponse.json({ error: "取引先と修理案件を指定してください" }, { status: 400 });
    }

    // 取引先取得・請求書番号採番
    const customer = await prisma.customer.findUnique({ where: { id: customerId } });
    if (!customer) {
        return NextResponse.json({ error: "取引先が見つかりません" }, { status: 404 });
    }

    const isB2C = customer.type === "individual";
    if (discountRateBps !== undefined) {
        if (isB2C) return NextResponse.json({ error: "個人請求書に割引率は指定できません" }, { status: 400 });
        try { parseDiscountBps(discountRateBps); }
        catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: 400 }); }
    }
    if (!isB2C && !parseBillingMonth(billingMonth)) {
        return NextResponse.json({ error: "対象月はYYYY-MM形式で指定してください" }, { status: 400 });
    }
    const bounds = !isB2C ? billingMonthBounds(billingMonth!) : null;

    // 対象修理の合計金額を計算
    const uniqueRepairIds = Array.from(new Set(repairIds));
    const repairs = await prisma.repair.findMany({
        where: { id: { in: uniqueRepairIds } },
        include: {
            estimate: { include: { items: true } },
            deliveryNote: { select: { id: true, slipNumber: true, issuedDate: true, customerId: true, shippingFee: true, pricingTaxMode: true, goodsSubtotalAmount: true } },
        },
    });

    if (
        repairs.length !== uniqueRepairIds.length
        || repairs.some((repair) => repair.customerId !== customerId || repair.invoiceId !== null
            || (bounds && !isB2BBillingRepairEligible(repair, customerId, bounds)))
    ) {
        return NextResponse.json({ error: "請求対象の案件を確認してください" }, { status: 400 });
    }

    const subtotal = repairs.reduce((sum, r) => {
        return sum + calculateInvoiceRepairSubtotal(r);
    }, 0);
    let pricingTaxMode: ReturnType<typeof commonEstimateMode>;
    try { pricingTaxMode = commonEstimateMode(repairs); }
    catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "税表示方式を確認してください" }, { status: 400 }); }
    if (repairs.some(repair => repair.deliveryNote && repair.deliveryNote.pricingTaxMode !== pricingTaxMode)) {
        return NextResponse.json({ error: "納品書と見積の税表示方式が一致しません" }, { status: 400 });
    }

    // トランザクションで請求書作成・修理紐付け・SEQ更新
    try {
    const repairSnapshots = buildInvoiceRepairSnapshotData(repairs, pricingTaxMode);
    const invoice = await prisma.$transaction(async (tx) => {
        const { source, billingCustomerId } = await resolveInvoiceRecipientForIssue(tx, customerId);
        if (source.type !== customer.type) throw new Error("請求元の顧客区分が変更されました。再読み込みしてください");
        const discount = isB2C ? null : await tx.b2BInvoiceDiscountSetting.findUnique({ where: { id: 1 } });
        const latestCustomer = isB2C ? null : await tx.customer.findUnique({ where: { id: customerId }, select: { invoiceDiscountOverrideBps: true } });
        if (!isB2C && (!discount || !latestCustomer)) throw new Error("請求割引設定を確認できません");
        const effectiveDiscountBps = isB2C ? null : resolveDiscountBps(discountRateBps,
            latestCustomer!.invoiceDiscountOverrideBps, discount!.standardRateBps);
        if (source.type !== "business" && repairs.some(r => (r.deliveryNote?.goodsSubtotalAmount ?? 0) > 0)) throw new Error("物品付き納品書は法人請求のみ利用できます");
        await lockInvoiceDeliverySelection(tx, customerId, repairs);
        const goods = goodsAmountsForNotes(repairs);
        let newSeq: number;
        let invoiceNumber: string;

        if (isB2C) {
            invoiceNumber = await getNextB2CInvoiceNumberForTransaction(tx);
            newSeq = Number.parseInt(invoiceNumber.slice(3), 10);
        } else {
            // Keep the existing B2B per-customer numbering behavior unchanged.
            ({ sequence: newSeq, invoiceNumber } = nextB2BSourceInvoiceNumber(source));
        }

        const created = await tx.invoice.create({
            data: {
                invoiceNumber,
                issuedDate,
                customerId,
                billingCustomerId,
                ...(isB2C ? calculateIssuedInvoiceAmounts(subtotal, aggregateDeliveryShipping(repairs), pricingTaxMode)
                    : invoiceAmountsWithGoods(subtotal, goods.subtotal, aggregateDeliveryShipping(repairs), pricingTaxMode, effectiveDiscountBps!, goods.tax)),
                pricingTaxMode,
                billingMonth: isB2C ? null : billingMonth,
                paymentDueDate: isB2C ? getB2CPaymentDueDate() : b2bPaymentDueDate(billingMonth!),
            },
        });
        await tx.invoiceRepairSnapshot.createMany({
            data: repairSnapshots.map((row) => ({ ...row, invoiceId: created.id })),
        });
        const claimed = await tx.repair.updateMany({
            where: { id: { in: uniqueRepairIds }, customerId, invoiceId: null },
            data: { invoiceId: created.id },
        });
        if (claimed.count !== uniqueRepairIds.length) {
            throw new Error("請求対象が変更されました。再読み込みしてください");
        }
        if (isB2C) await applyPrepaymentAllocations(tx, {
            invoiceId: created.id, customerId, repairIds: uniqueRepairIds,
            gross: created.grossTotalAmount, requested: allocations,
        });
        else await allocateHistoricalRefunds(tx, created);
        await tx.customer.update({
            where: { id: customerId },
            data: { seqInvoice: newSeq },
        });
        return created;
    }, { timeout: 20_000 }); // The default 5s can expire during multi-repair invoice writes.

    return NextResponse.json(invoice, { status: 201 });
    } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "請求書を作成できません" }, { status: 409 });
    }
}
