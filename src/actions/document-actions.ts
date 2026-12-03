"use server";

import { prisma } from "@/lib/prisma";
import {
    buildInvoiceRepairSnapshotData,
    calculateIssuedInvoiceAmounts,
    calculateInvoiceRepairSubtotal,
    aggregateDeliveryShipping,
} from "@/lib/invoice-repair-snapshots";
import { assertNoDuplicateReturnShipping, assertSingleCustomerDeliverySelection, validateDeliveryShipping, type DeliveryShippingInput } from "@/lib/delivery-shipping";
import { getB2CPaymentDueDate, getNextB2CInvoiceNumberForTransaction } from "@/lib/invoice-numbering";
import { nextB2BSourceInvoiceNumber, resolveInvoiceRecipientForIssue } from "@/lib/invoice-recipient";
import { revalidatePath } from "next/cache";
import { applyPrepaymentAllocations, availablePrepayment, findEligiblePrepayments, suggestPrepaymentAllocations, type RequestedAllocation } from "@/lib/prepayment-allocation";
import { b2bPaymentDueDate, billingMonthBounds, billingMonthFromDate, isB2BBillingRepairEligible } from "@/lib/b2b-billing-month";
import { getAdminApiIdentity } from "@/lib/admin-api-auth";
import { resolveIssuedDate } from "@/lib/document-issued-date";
import { calculateTaxableAmounts, commonEstimateMode, sumCustomerLines } from "@/lib/pricing-tax";
import { lockEstimateOptions, parseOptionSet, realCommonLineCount } from "@/lib/estimate-options";
import { resolveDiscountBps } from "@/lib/b2b-invoice-discount";
import { allocateHistoricalRefunds } from "@/lib/b2b-historical-refund-allocation";
import { deliveryAmountsWithGoods, goodsAmountsForNotes, invoiceAmountsWithGoods, validateDeliveryGoods, type DeliveryGoodsItem } from "@/lib/b2b-delivery-goods";
import { lockInvoiceDeliverySelection } from "@/lib/invoice-delivery-selection";
import { fullGoodsNoteSelectionMessage } from "@/lib/b2b-invoice-preview";
import { Prisma } from "@prisma/client";

export async function previewBulkInvoiceAllocations(repairIds: number[]) {
    if (!await getAdminApiIdentity()) throw new Error("認証が必要です");
    const ids = [...new Set(repairIds)];
    if (!ids.length || ids.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new Error("修理案件を選択してください");
    const repairs = await prisma.repair.findMany({ where: { id: { in: ids } },
        include: { customer: true, estimate: { include: { items: true } },
            deliveryNote: { select: { id: true, slipNumber: true, issuedDate: true, shippingFee: true, pricingTaxMode: true, goodsSubtotalAmount: true,
                _count: { select: { repairs: true } } } } } });
    if (repairs.length !== ids.length || repairs.some(repair => repair.invoiceId !== null)) throw new Error("請求対象が変更されました");
    const groups = new Map<number, typeof repairs>();
    for (const repair of repairs) groups.set(repair.customerId, [...(groups.get(repair.customerId) ?? []), repair]);
    const result = [];
    for (const [customerId, group] of groups) {
        const mode = commonEstimateMode(group);
        if (group.some(repair => repair.deliveryNote && repair.deliveryNote.pricingTaxMode !== mode)) throw new Error("納品書と見積の税表示方式が一致しません");
        const lineSum = group.reduce((sum, repair) => sum + calculateInvoiceRepairSubtotal(repair), 0);
        const isB2C = group[0].customer.type === "individual";
        const standard = isB2C ? null : await prisma.b2BInvoiceDiscountSetting.findUnique({ where: { id: 1 } });
        if (!isB2C && !standard) throw new Error("請求割引設定を確認できません");
        const discountRateBps = isB2C ? null : resolveDiscountBps(null, group[0].customer.invoiceDiscountOverrideBps, standard!.standardRateBps);
        const goods = goodsAmountsForNotes(group);
        for (const repair of group) {
            const note = repair.deliveryNote;
            if (note && note.goodsSubtotalAmount > 0 && group.filter(row => row.deliveryNoteId === note.id).length !== note._count.repairs) {
                throw new Error(`${note.slipNumber}: ${fullGoodsNoteSelectionMessage}`);
            }
        }
        const gross = isB2C ? calculateIssuedInvoiceAmounts(lineSum, aggregateDeliveryShipping(group), mode).grossTotalAmount
            : invoiceAmountsWithGoods(lineSum, goods.subtotal, aggregateDeliveryShipping(group), mode, discountRateBps!, goods.tax).grossTotalAmount;
        const payments = isB2C ? await findEligiblePrepayments(prisma, customerId, group.map(repair => repair.id)) : [];
        const receivedPrepaymentAmount = payments.reduce((sum, payment) => sum + payment.amount, 0);
        const availablePrepaymentAmount = payments.reduce((sum, payment) => sum + availablePrepayment(payment), 0);
        const eligible = payments.map(payment => ({ id: payment.id, repairId: payment.repairId, purpose: payment.purpose,
            paidAt: payment.paidAt, receivedAmount: payment.amount,
            availableAmount: availablePrepayment(payment) })).filter(payment => payment.availableAmount > 0);
        result.push({ customerId, customerName: group[0].customer.name, isB2C, gross, discountRateBps,
            lineSum, goodsSubtotal: goods.subtotal, goodsTax: goods.tax, shippingFeeAmount: aggregateDeliveryShipping(group), pricingTaxMode: mode,
            preOctoberDeliveryCount: group.filter(repair => repair.deliveryNote && repair.deliveryNote.issuedDate < new Date("2026-10-01T00:00:00+09:00")).length,
            receivedPrepaymentAmount, availablePrepaymentAmount,
            repairs: group.map(repair => ({ id: repair.id, inquiryNumber: repair.inquiryNumber })),
            payments: eligible, suggested: suggestPrepaymentAllocations(payments, gross) });
    }
    return result;
}

export async function generateBulkDocument(repairIds: number[], type: 'delivery' | 'invoice' | 'estimate' | 'warranty', allocationsByCustomer?: Record<number, RequestedAllocation[]>, issueDate?: string, shippingInput?: DeliveryShippingInput, discountRatesByCustomer?: Record<number, number>, goodsInput?: DeliveryGoodsItem[]) {
    try {
        if (!await getAdminApiIdentity()) throw new Error("認証が必要です");
        const issuedDate = resolveIssuedDate(issueDate);
        const shipping = type === "delivery" ? validateDeliveryShipping(shippingInput!) : null;
        if (type !== "delivery" && goodsInput?.length) throw new Error("物品は納品書にだけ追加できます");
        const goods = type === "delivery" ? validateDeliveryGoods(goodsInput ?? []) : { items: [], subtotal: 0 };
        if (repairIds.length === 0) return { success: false, error: "No repairs selected" };

        const uniqueRepairIds = Array.from(new Set(repairIds));
        const repairs = await prisma.repair.findMany({
            where: { id: { in: uniqueRepairIds } },
            include: {
                customer: true,
                estimate: { include: { items: true } },
                estimateOptionSet: { include: { choices: { include: { lines: true } } } },
                deliveryNote: { select: { id: true, slipNumber: true, issuedDate: true, customerId: true, shippingFee: true, pricingTaxMode: true, goodsSubtotalAmount: true } },
            }
        });

        if (repairs.length === 0) return { success: false, error: "Repairs not found" };
        if (type === "delivery") {
            if (goods.items.length && (repairs.some(repair => repair.customer.type !== "business") || new Set(repairs.map(repair => repair.customerId)).size !== 1)) throw new Error("物品追加は法人の同一取引先への納品書だけで利用できます");
            assertNoDuplicateReturnShipping(repairs, shipping!.shippingFee);
            if (repairs.length !== uniqueRepairIds.length) return { success: false, error: "納品書の対象案件を再確認してください" };
            assertSingleCustomerDeliverySelection(repairs);
        }
        if (type === "invoice" && repairs.length !== uniqueRepairIds.length) {
            return { success: false, error: "請求対象の案件を確認してください" };
        }
        if (type === "invoice") {
            const invoicedRepairs = repairs.filter((repair) => repair.invoiceId !== null);
            if (invoicedRepairs.length > 0) {
                return {
                    success: false,
                    error: `請求済みの案件が含まれています: ${invoicedRepairs.map((repair) => repair.inquiryNumber).join("、")}`,
                };
            }
        }

        const repairsByCustomer: Record<number, typeof repairs> = {};
        for (const r of repairs) {
            if (!repairsByCustomer[r.customerId]) repairsByCustomer[r.customerId] = [];
            repairsByCustomer[r.customerId].push(r);
        }

        const customerIds = Object.keys(repairsByCustomer).map(Number);
        if (type === "invoice") {
            for (const customerId of customerIds) {
                const group = repairsByCustomer[customerId];
                if (group[0].customer.type === "individual") continue;
                const month = group[0].deliveryNote && billingMonthFromDate(group[0].deliveryNote.issuedDate);
                if (!month || group.some(repair => !isB2BBillingRepairEligible(repair, customerId, billingMonthBounds(month)))) {
                    return { success: false, error: "法人請求は同じ対象月の納品済み未請求案件を選択してください" };
                }
            }
        }
        let lastDocumentId = null;
        let createdCount = 0;

        for (const customerId of customerIds) {
            const customerRepairs = repairsByCustomer[customerId];
            const customer = customerRepairs[0].customer;
            const prefix = customer.prefix || "X";

            // Calculate Totals from all selected repairs
            const pricingTaxMode = type === "warranty" ? "EXCLUSIVE" : commonEstimateMode(customerRepairs);
            if (type === "invoice" && customerRepairs.some(repair => repair.deliveryNote && repair.deliveryNote.pricingTaxMode !== pricingTaxMode)) {
                throw new Error("納品書と見積の税表示方式が一致しません");
            }
            const lineSum = type === "warranty" ? 0 : customerRepairs.reduce((sum, repair) => sum + sumCustomerLines(repair.estimate?.items ?? []), 0);

            let seq = 0;
            let docNumber = "";
            let documentId = null;

            if (type === 'delivery') {
                const note = await prisma.$transaction(async tx => {
                  const [lockedCustomer] = await tx.$queryRaw<{ type: string; prefix: string | null }[]>`
                    SELECT "type", "prefix" FROM "Customer" WHERE "id" = ${customerId} FOR UPDATE`;
                  if (!lockedCustomer || lockedCustomer.type !== customer.type || lockedCustomer.prefix !== customer.prefix) {
                    throw new Error("納品先が変更されました。再読み込みしてください");
                  }
                  const repairIds = customerRepairs.map(repair => repair.id);
                  const previousNotes = [...new Set(customerRepairs.flatMap(repair => repair.deliveryNoteId ?? []))].sort((a, b) => a - b);
                  if (previousNotes.length) {
                    const lockedNotes = await tx.$queryRaw<{ goodsSubtotalAmount: number }[]>`
                      SELECT "goodsSubtotalAmount" FROM "DeliveryNote" WHERE "id" IN (${Prisma.join(previousNotes)})
                      ORDER BY "id" FOR UPDATE`;
                    if (lockedNotes.length !== previousNotes.length) throw new Error("納品書が変更されました。再読み込みしてください");
                    if (lockedNotes.some(note => note.goodsSubtotalAmount > 0)) throw new Error("物品付き納品書の修理案件は他の納品書へ移せません");
                    if (goods.items.length) throw new Error("物品は未発行の修理案件と一緒に追加してください");
                  }
                  const locked = await tx.$queryRaw<{ id: number; customerId: number; deliveryNoteId: number | null; invoiceId: number | null }[]>`
                    SELECT "id", "customerId", "deliveryNoteId", "invoiceId" FROM "Repair" WHERE "id" IN (${Prisma.join(repairIds)}) ORDER BY "id" FOR UPDATE`;
                  const selection = new Map(customerRepairs.map(repair => [repair.id, repair.deliveryNoteId]));
                  if (locked.length !== customerRepairs.length || locked.some(r => r.customerId !== customerId
                    || r.deliveryNoteId !== selection.get(r.id) || r.invoiceId !== null)) {
                    throw new Error("納品対象が変更されたか、請求済みです。再読み込みしてください");
                  }
                  const fresh = await tx.repair.findMany({ where: { id: { in: repairIds } },
                    include: { estimate: { include: { items: true } } } });
                  assertNoDuplicateReturnShipping(fresh, shipping!.shippingFee);
                  if (commonEstimateMode(fresh) !== pricingTaxMode ||
                    sumCustomerLines(fresh.flatMap(repair => repair.estimate?.items ?? [])) !== lineSum) {
                    throw new Error("修理金額または税表示方式が変更されました。再読み込みしてください");
                  }
                  const { totalAmount, taxAmount } = deliveryAmountsWithGoods(lineSum, goods.subtotal, shipping!.shippingFee, pricingTaxMode);
                  const last = await tx.deliveryNote.findFirst({ where: { slipNumber: { startsWith: prefix } }, orderBy: { id: "desc" } });
                  const nextSeq = last ? parseInt(last.slipNumber.replace(/\D/g, "") || "0", 10) + 1 : 1;
                  const created = await tx.deliveryNote.create({
                    data: {
                        slipNumber: `${prefix}D-${String(nextSeq).padStart(3, "0")}`,
                        issuedDate,
                        customerId: customerId,
                        totalAmount,
                        taxAmount,
                        goodsItems: goods.items,
                        goodsSubtotalAmount: goods.subtotal,
                        pricingTaxMode,
                        ...shipping,
                        repairs: { connect: customerRepairs.map(r => ({ id: r.id })) }
                    }
                  });
                  await tx.customer.update({ where: { id: customerId }, data: { seqDelivery: nextSeq } });
                  return created;
                });
                documentId = note.id;
            } else if (type === 'invoice') {
                const isB2C = customer.type === "individual";
                const billingMonth = !isB2C && customerRepairs[0].deliveryNote
                    ? billingMonthFromDate(customerRepairs[0].deliveryNote.issuedDate) : null;
                const invoice = await prisma.$transaction(async (tx) => {
                  const { source, billingCustomerId } = await resolveInvoiceRecipientForIssue(tx, customerId);
                  if (source.type !== customer.type || source.prefix !== customer.prefix) {
                    throw new Error("請求元の顧客設定が変更されました。再読み込みしてください");
                  }
                  const standard = isB2C ? null : await tx.b2BInvoiceDiscountSetting.findUnique({ where: { id: 1 } });
                  const latestCustomer = isB2C ? null : await tx.customer.findUnique({ where: { id: customerId }, select: { invoiceDiscountOverrideBps: true } });
                  if (!isB2C && (!standard || !latestCustomer)) throw new Error("請求割引設定を確認できません");
                  const rate = isB2C ? null : resolveDiscountBps(discountRatesByCustomer?.[customerId], latestCustomer!.invoiceDiscountOverrideBps, standard!.standardRateBps);
                  if (source.type !== "business" && customerRepairs.some(r => (r.deliveryNote?.goodsSubtotalAmount ?? 0) > 0)) throw new Error("物品付き納品書は法人請求のみ利用できます");
                  await lockInvoiceDeliverySelection(tx, customerId, customerRepairs);
                  const goods = goodsAmountsForNotes(customerRepairs);
                  const sourceNumber = isB2C ? null : nextB2BSourceInvoiceNumber(source);
                  const invoiceNumber = isB2C
                    ? await getNextB2CInvoiceNumberForTransaction(tx)
                    : sourceNumber!.invoiceNumber;
                  const invoiceSeq = isB2C
                    ? Number.parseInt(invoiceNumber.slice(3), 10)
                    : sourceNumber!.sequence;
                  const dueDate = isB2C ? getB2CPaymentDueDate() : b2bPaymentDueDate(billingMonth!);
                  const created = await tx.invoice.create({
                    data: {
                        invoiceNumber,
                        issuedDate,
                        customerId: customerId,
                        billingCustomerId,
                        ...(isB2C ? calculateIssuedInvoiceAmounts(lineSum, aggregateDeliveryShipping(customerRepairs), pricingTaxMode)
                          : invoiceAmountsWithGoods(lineSum, goods.subtotal, aggregateDeliveryShipping(customerRepairs), pricingTaxMode, rate!, goods.tax)),
                        pricingTaxMode,
                        billingMonth,
                        paymentDueDate: dueDate,
                        repairSnapshots: { create: buildInvoiceRepairSnapshotData(customerRepairs, pricingTaxMode) },
                    }
                  });
                  const claimed = await tx.repair.updateMany({
                    where: { id: { in: customerRepairs.map(r => r.id) }, customerId, invoiceId: null },
                    data: { invoiceId: created.id },
                  });
                  if (claimed.count !== customerRepairs.length) {
                    throw new Error("請求対象が変更されました。再読み込みしてください");
                  }
                  if (isB2C) await applyPrepaymentAllocations(tx, {
                    invoiceId: created.id, customerId, repairIds: customerRepairs.map(r => r.id),
                    gross: created.grossTotalAmount, requested: allocationsByCustomer?.[customerId] ?? [],
                  });
                  else await allocateHistoricalRefunds(tx, created);
                  await tx.customer.update({ where: { id: customerId }, data: { seqInvoice: invoiceSeq } });
                  return created;
                });
                documentId = invoice.id;
            } else if (type === 'estimate') {
                const { totalAmount, taxAmount } = calculateTaxableAmounts(lineSum, pricingTaxMode);
                const lastEstimate = await prisma.estimateDocument.findFirst({
                    where: { estimateNumber: { startsWith: prefix } },
                    orderBy: { id: 'desc' }
                });
                seq = lastEstimate
                    ? (parseInt(lastEstimate.estimateNumber.replace(/\D/g, '') || '0', 10) + 1)
                    : 1;
                docNumber = `${prefix}E-${String(seq).padStart(3, '0')}`;

                const estimateDoc = await prisma.$transaction(async (tx) => {
                  await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} FOR UPDATE`;
                  for (const repairId of customerRepairs.map(r => r.id).sort((a, b) => a - b)) {
                    await lockEstimateOptions(tx, repairId);
                    await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" = ${repairId} FOR UPDATE`;
                    const previous = customerRepairs.find(r => r.id === repairId)!;
                    if (previous.estimate) {
                      await tx.$queryRaw`SELECT "id" FROM "Estimate" WHERE "id" = ${previous.estimate.id} FOR UPDATE`;
                      for (const item of previous.estimate.items) await tx.$queryRaw`SELECT "id" FROM "EstimateItem" WHERE "id" = ${item.id} FOR UPDATE`;
                    }
                    if (previous.estimateOptionSet) {
                      await tx.$queryRaw`SELECT "id" FROM "EstimateOptionSet" WHERE "id" = ${previous.estimateOptionSet.id} FOR UPDATE`;
                      for (const choice of previous.estimateOptionSet.choices) {
                        await tx.$queryRaw`SELECT "id" FROM "EstimateOptionChoice" WHERE "id" = ${choice.id} FOR UPDATE`;
                        for (const line of choice.lines) await tx.$queryRaw`SELECT "id" FROM "EstimateOptionLine" WHERE "id" = ${line.id} FOR UPDATE`;
                      }
                    }
                  }
                  const fresh = await tx.repair.findMany({ where: { id: { in: customerRepairs.map(r => r.id) } }, include: {
                    customer: true, estimate: { include: { items: true } },
                    estimateOptionSet: { include: { choices: { include: { lines: true } } } },
                  } });
                  const relevant = (r: Pick<typeof customerRepairs[number], "id" | "customerId" | "estimateDocumentId" | "customer" | "estimate" | "estimateOptionSet">) => ({
                    id: r.id, customerId: r.customerId, estimateDocumentId: r.estimateDocumentId,
                    customer: { type: r.customer.type, pricingTaxMode: r.customer.pricingTaxMode },
                    estimate: r.estimate && { ...r.estimate, items: [...r.estimate.items].sort((a, b) => a.id - b.id) },
                    estimateOptionSet: r.estimateOptionSet && { ...r.estimateOptionSet, choices: [...r.estimateOptionSet.choices]
                      .sort((a, b) => a.id - b.id).map(c => ({ ...c, lines: [...c.lines].sort((a, b) => a.id - b.id) })) },
                  });
                  if (fresh.length !== customerRepairs.length || JSON.stringify(fresh.map(relevant).sort((a, b) => a.id - b.id)) !==
                      JSON.stringify(customerRepairs.map(relevant).sort((a, b) => a.id - b.id))) {
                    throw new Error("見積内容が変更されました。再読み込みしてください");
                  }
                  for (const repair of fresh) if (repair.estimateOptionSet?.isActive) {
                    if (!repair.estimate || repair.estimate.pricingTaxMode !== pricingTaxMode ||
                        repair.customer.pricingTaxMode !== pricingTaxMode) throw new Error("選択肢付き見積の取引先・税表示方式を確認してください");
                    parseOptionSet(repair.estimateOptionSet, realCommonLineCount(repair.estimate.items));
                  }
                  const created = await tx.estimateDocument.create({
                    data: {
                        estimateNumber: docNumber,
                        issuedDate,
                        customerId: customerId,
                        totalAmount,
                        taxAmount,
                        pricingTaxMode,
                        repairs: { connect: customerRepairs.map(r => ({ id: r.id })) }
                    }
                  });
                  await tx.customer.update({ where: { id: customerId }, data: { seqEstimate: seq } });
                  return created;
                }, { timeout: 20000 });
                documentId = estimateDoc.id;
            } else if (type === 'warranty') {
                const lastWarranty = await prisma.warranty.findFirst({
                    where: { warrantyNumber: { startsWith: prefix } },
                    orderBy: { id: 'desc' }
                });
                seq = lastWarranty
                    ? (parseInt(lastWarranty.warrantyNumber.replace(/\D/g, '') || '0', 10) + 1)
                    : 1;
                docNumber = `${prefix}W-${String(seq).padStart(3, '0')}`;

                // 保証期間: 納品日 or 今日から1年
                const baseDate = customerRepairs[0].deliveryDateActual || new Date();
                const guaranteeEnd = new Date(baseDate);
                guaranteeEnd.setFullYear(guaranteeEnd.getFullYear() + 1);

                const warranty = await prisma.warranty.create({
                    data: {
                        warrantyNumber: docNumber,
                        issuedDate,
                        customerId,
                        guaranteeStart: baseDate,
                        guaranteeEnd,
                        repairs: { connect: customerRepairs.map(r => ({ id: r.id })) }
                    }
                });
                await prisma.customer.update({ where: { id: customerId }, data: { seqWarranty: seq } });
                documentId = warranty.id;
            }

            if (documentId) {
                lastDocumentId = documentId;
                createdCount++;
            }
        }

        revalidatePath("/repairs");
        return { success: true, count: createdCount, documentId: createdCount === 1 ? lastDocumentId : null };

    } catch (e) {
        console.error(e);
        return { success: false, error: e instanceof Error ? e.message : "Unknown error" };
    }
}

export async function generateWarrantyDocument(repairId: number, issueDate?: string) {
    try {
        if (!await getAdminApiIdentity()) throw new Error("認証が必要です");
        const issuedDate = resolveIssuedDate(issueDate);
        const repair = await prisma.repair.findUnique({
            where: { id: repairId },
            include: {
                customer: true,
                warranty: true,
            }
        });

        if (!repair) return { success: false, error: "Repair not found" };
        if (repair.warrantyId && repair.warranty) {
            return { success: true, documentId: repair.warranty.id, alreadyIssued: true };
        }

        const customer = repair.customer;
        const prefix = customer.prefix || "X";

        const lastWarranty = await prisma.warranty.findFirst({
            where: { warrantyNumber: { startsWith: prefix } },
            orderBy: { id: 'desc' }
        });
        const seq = lastWarranty
            ? (parseInt(lastWarranty.warrantyNumber.replace(/\D/g, '') || '0', 10) + 1)
            : 1;
        const warrantyNumber = `${prefix}W-${String(seq).padStart(3, '0')}`;

        const baseDate = repair.deliveryDateActual || new Date();
        const guaranteeEnd = new Date(baseDate);
        guaranteeEnd.setFullYear(guaranteeEnd.getFullYear() + 1);

        const warranty = await prisma.warranty.create({
            data: {
                warrantyNumber,
                issuedDate,
                customerId: customer.id,
                guaranteeStart: baseDate,
                guaranteeEnd,
                repairs: { connect: [{ id: repair.id }] }
            }
        });

        await prisma.customer.update({
            where: { id: customer.id },
            data: { seqWarranty: seq }
        });

        revalidatePath("/repairs");
        revalidatePath(`/repairs/${repairId}`);

        return { success: true, documentId: warranty.id, alreadyIssued: false };
    } catch (e) {
        console.error(e);
        return { success: false, error: e instanceof Error ? e.message : "Unknown error" };
    }
}
