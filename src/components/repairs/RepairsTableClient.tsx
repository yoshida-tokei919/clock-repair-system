"use client";

import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { FileText, Truck } from "lucide-react";
import { useRouter } from "next/navigation";
import { repairCommentsUrl } from "@/lib/repair-comments";
import { useToast } from "@/components/ui/use-toast";
import { generateBulkDocument, previewBulkInvoiceAllocations } from "@/actions/document-actions";
import { percentInputToBps } from "@/lib/b2b-invoice-discount";
import { invoiceAmountsWithGoods } from "@/lib/b2b-delivery-goods";
import { useAutoRefreshOnReturn } from "@/hooks/use-auto-refresh-on-return";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { IssuedDateDialog } from "@/components/documents/IssuedDateDialog";
import { formatIssuedDate } from "@/lib/document-issued-date";
import { DeliveryIssueDialog } from "@/components/documents/DeliveryIssueDialog";
import type { DeliveryShippingInput } from "@/lib/delivery-shipping";
import type { DeliveryGoodsItem } from "@/lib/b2b-delivery-goods";
import { commonEstimateMode, sumCustomerLines } from "@/lib/pricing-tax";
import type { CustomerDefaultShipping } from "@/lib/customer-default-shipping";
import type { RepairTagReleasePreview } from "@/lib/repair-tag-release";
import type { BulkDeliveryPreview } from "@/lib/repair-bulk-delivery";
import { RepairListView, type ListRepair } from "@/components/repairs/RepairListView";

interface RepairsTableClientProps {
    repairs: ListRepair[];
}

export function RepairsTableClient({ repairs }: RepairsTableClientProps) {
    const [invoicePreview, setInvoicePreview] = useState<Awaited<ReturnType<typeof previewBulkInvoiceAllocations>> | null>(null);
    const [invoiceDiscountRates, setInvoiceDiscountRates] = useState<Record<number, number | "">>({});
    const [requestedAllocations, setRequestedAllocations] = useState<Record<number, Record<number, number>>>({});
    const [selectedIds, setSelectedIds] = useState<number[]>([]);
    const [tagPreview, setTagPreview] = useState<RepairTagReleasePreview | null>(null);
    const [tagBusy, setTagBusy] = useState(false);
    const [deliveryPreview, setDeliveryPreview] = useState<BulkDeliveryPreview | null>(null);
    const [deliveryBusy, setDeliveryBusy] = useState(false);
    const [releaseOnDelivery, setReleaseOnDelivery] = useState(true);
    const [acknowledgeUnissued, setAcknowledgeUnissued] = useState(false);
    const deliverySubmitting = useRef(false);
    const deliverySelectedIds = useRef<number[]>([]);
    const tagLocked = useRef(false);
    const tagSubmitting = useRef(false);
    const tagSelectedIds = useRef<number[]>([]);
    const deliveryCustomerDefault = useMemo<CustomerDefaultShipping | null>(() => {
        const selectedCustomers = repairs.filter(repair => selectedIds.includes(repair.id)).map(repair => repair.customer);
        const customer = selectedCustomers.length > 0 && selectedCustomers.every(row => row.id === selectedCustomers[0].id)
            ? selectedCustomers[0] : null;
        return customer?.type === "business" ? {
            defaultShippingCarrierCode: customer.defaultShippingCarrierCode,
            defaultShippingServiceCode: customer.defaultShippingServiceCode,
            defaultShippingSize: customer.defaultShippingSize, defaultShippingFee: customer.defaultShippingFee,
        } : null;
    }, [repairs, selectedIds]);
    const [activeMessage, setActiveMessage] = useState<{
        id: number;
        repairId: number;
        inquiryNumber: string;
        body: string;
        createdAt: Date;
    } | null>(null);
    const router = useRouter();
    const { toast } = useToast();
    const [isGenerating, setIsGenerating] = useState(false);
    const [issueType, setIssueType] = useState<"delivery" | "estimate" | "warranty" | null>(null);
    const deliveryRepairs = useMemo(() => {
        if (issueType !== "delivery") return null;
        const selected = repairs.filter(repair => selectedIds.includes(repair.id));
        try {
            return {
                lineSum: sumCustomerLines(selected.flatMap(repair => repair.estimate?.items ?? [])),
                mode: commonEstimateMode(selected),
                canAddGoods: selected.every(repair => repair.deliveryNoteId === null && repair.invoiceId === null),
            };
        } catch {
            return null;
        }
    }, [issueType, repairs, selectedIds]);
    const [invoiceIssueDate, setInvoiceIssueDate] = useState("");
    const [invoiceDateEdited, setInvoiceDateEdited] = useState(false);
    const bulkInvoiceAmounts = invoicePreview?.map(group => {
        const rate = invoiceDiscountRates[group.customerId];
        if (group.isB2C || rate === "" || rate == null || !Number.isInteger(rate) || rate < 0 || rate > 10000) return null;
        try {
            return { amounts: invoiceAmountsWithGoods(group.lineSum, group.goodsSubtotal, group.shippingFeeAmount, group.pricingTaxMode, rate, group.goodsTax) };
        } catch (error) {
            return { error: error instanceof Error ? error.message : "請求金額を確認してください" };
        }
    }) ?? [];
    useAutoRefreshOnReturn({
        refreshOnMount: false,
        refreshOnFocus: false,
        minimumHiddenMs: 30_000,
        restoredPageShowOnly: true,
    });

    const toggleSelectAll = (checked: boolean | "indeterminate") => {
        if (tagLocked.current) return;
        setSelectedIds(checked === true ? repairs.map((r) => r.id) : []);
    };

    const setRepairSelected = (id: number, checked: boolean | "indeterminate") => {
        if (tagLocked.current) return;
        setSelectedIds((prev) => {
            if (checked === true) {
                return prev.includes(id) ? prev : [...prev, id];
            }
            return prev.filter((selectedId) => selectedId !== id);
        });
    };

    const toggleRepairSelected = (id: number) => {
        if (tagLocked.current) return;
        setSelectedIds((prev) =>
            prev.includes(id)
                ? prev.filter((selectedId) => selectedId !== id)
                : [...prev, id]
        );
    };

    const closeTagPreview = () => {
        if (tagBusy) return;
        setTagPreview(null);
        tagSelectedIds.current = [];
        tagLocked.current = false;
    };

    const tagRequest = async (method: "POST" | "PUT", body: unknown) => {
        const response = await fetch("/api/repairs/physical-tag-release", {
            method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || "NFCタグ割当の解除に失敗しました。");
        return result;
    };

    const openTagPreview = async () => {
        if (tagLocked.current || selectedIds.length === 0) return;
        tagLocked.current = true;
        tagSelectedIds.current = [...selectedIds];
        setTagBusy(true);
        try {
            setTagPreview(await tagRequest("POST", { repairIds: tagSelectedIds.current }));
        } catch (error) {
            tagLocked.current = false;
            tagSelectedIds.current = [];
            toast({ title: "NFCタグの確認に失敗しました", description: error instanceof Error ? error.message : "再読み込みしてください", variant: "destructive" });
        } finally { setTagBusy(false); }
    };

    const confirmTagRelease = async () => {
        if (!tagPreview?.releasable || tagSubmitting.current) return;
        tagSubmitting.current = true;
        setTagBusy(true);
        try {
            const result = await tagRequest("PUT", { confirmed: true, repairIds: tagSelectedIds.current,
                snapshot: tagPreview.rows.map(row => ({ repairId: row.repairId, assignmentId: row.assignmentId, physicalTagId: row.physicalTagId })) });
            toast({ title: "NFCタグ割当を解除しました", description: `${result.releasedCount}件解除、未割当${result.skippedCount}件をスキップしました。` });
            setTagPreview(null);
            setSelectedIds([]);
            tagSelectedIds.current = [];
            tagLocked.current = false;
            router.refresh();
        } catch (error) {
            toast({ title: "NFCタグ割当の解除に失敗しました", description: error instanceof Error ? error.message : "再確認してください", variant: "destructive" });
            setTagPreview(null);
            tagSelectedIds.current = [];
            tagLocked.current = false;
        } finally { tagSubmitting.current = false; setTagBusy(false); }
    };

    const closeDeliveryPreview = () => {
        if (deliveryBusy) return;
        setDeliveryPreview(null);
        setAcknowledgeUnissued(false);
        deliverySelectedIds.current = [];
        tagLocked.current = false;
    };

    const openDeliveryPreview = async () => {
        if (tagLocked.current || selectedIds.length === 0) return;
        tagLocked.current = true;
        deliverySelectedIds.current = [...selectedIds];
        setReleaseOnDelivery(true);
        setAcknowledgeUnissued(false);
        setDeliveryBusy(true);
        try {
            const response = await fetch("/api/repairs/bulk-delivery", { method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ repairIds: deliverySelectedIds.current }) });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "納品対象を確認できませんでした。");
            setDeliveryPreview(result as BulkDeliveryPreview);
        } catch (error) {
            tagLocked.current = false;
            deliverySelectedIds.current = [];
            toast({ title: "一括納品の確認に失敗しました", description: error instanceof Error ? error.message : "再読み込みしてください", variant: "destructive" });
        } finally { setDeliveryBusy(false); }
    };

    const confirmDelivery = async () => {
        if (!deliveryPreview?.deliverable || (deliveryPreview.unissuedRepairIds.length > 0 && !acknowledgeUnissued) || deliverySubmitting.current) return;
        deliverySubmitting.current = true;
        setDeliveryBusy(true);
        try {
            const response = await fetch("/api/repairs/bulk-delivery", { method: "PUT", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ confirmed: true, repairIds: deliverySelectedIds.current, releaseTags: releaseOnDelivery,
                    snapshot: deliveryPreview.rows.map(row => ({ repairId: row.repairId, assignmentId: row.assignmentId, physicalTagId: row.physicalTagId })),
                    statusSnapshot: deliveryPreview.statusSnapshot,
                    acknowledgedUnissuedRepairIds: deliveryPreview.unissuedRepairIds.length > 0 ? deliveryPreview.unissuedRepairIds : [] }) });
            const result = await response.json();
            if (!response.ok) throw new Error(result.error || "一括納品に失敗しました。");
            toast({ title: `${result.deliveredCount}件を納品済みにしました`,
                description: releaseOnDelivery ? `NFCタグ割当 ${result.releasedCount}件解除、未割当 ${result.skippedCount}件。` : "NFCタグ割当は維持しました。" });
            setSelectedIds([]);
            router.refresh();
        } catch (error) {
            toast({ title: "一括納品に失敗しました", description: error instanceof Error ? error.message : "再確認してください", variant: "destructive" });
        } finally {
            setDeliveryPreview(null);
            setAcknowledgeUnissued(false);
            deliverySelectedIds.current = [];
            tagLocked.current = false;
            deliverySubmitting.current = false;
            setDeliveryBusy(false);
        }
    };

    const handleBulkAction = async (type: "delivery" | "estimate" | "invoice" | "warranty", issueDate?: string, allocations?: Record<number, { paymentId: number; allocatedAmount: number }[]>, shipping?: DeliveryShippingInput, goods?: DeliveryGoodsItem[]) => {
        if (selectedIds.length === 0) return;
        setIsGenerating(true);
        try {
            const result = await generateBulkDocument(selectedIds, type, allocations, issueDate, shipping,
                type === "invoice" ? Object.fromEntries(Object.entries(invoiceDiscountRates).filter(([, rate]) => rate !== "").map(([id, rate]) => [id, Number(rate)])) : undefined, goods);
            if (result.success) {
                setIssueType(null);
                setInvoicePreview(null);
                toast({
                    title: "作成完了",
                    description: `${result.count}件のドキュメントを作成しました。`,
                });
                if (result.count === 1 && result.documentId) {
                    if (type === "delivery") router.push(`/documents/delivery/${result.documentId}`);
                    if (type === "estimate") router.push(`/documents/estimate/${result.documentId}`);
                    if (type === "invoice") router.push(`/documents/invoice/${result.documentId}`);
                    if (type === "warranty") router.push(`/documents/warranty/${result.documentId}`);
                } else {
                    router.refresh();
                }
            } else {
                toast({
                    title: "エラー",
                    description: result.error,
                    variant: "destructive",
                });
            }
        } catch (e) {
            console.error(e);
            toast({
                title: "エラー",
                description: "予期せぬエラーが発生しました",
                variant: "destructive",
            });
        } finally {
            setIsGenerating(false);
        }
    };

    const openInvoicePreview = async () => {
        setIsGenerating(true);
        try {
            const preview = await previewBulkInvoiceAllocations(selectedIds);
            if (preview.some(group => !group.isB2C && (!Number.isInteger(group.discountRateBps) || group.discountRateBps == null || group.discountRateBps < 0 || group.discountRateBps > 10000))) {
                throw new Error("B2B請求書の割引率を取得できませんでした。設定を確認してから再試行してください。");
            }
            setInvoicePreview(preview);
            setInvoiceDiscountRates(Object.fromEntries(preview.filter(group => !group.isB2C).map(group => [group.customerId, group.discountRateBps!])));
            setInvoiceIssueDate(formatIssuedDate(new Date()));
            setInvoiceDateEdited(false);
            setRequestedAllocations(Object.fromEntries(preview.map(group => [group.customerId,
                Object.fromEntries(group.suggested.map(row => [row.paymentId, row.allocatedAmount]))])));
        } catch (error) {
            toast({ title: "請求書の確認に失敗しました", description: error instanceof Error ? error.message : "再読み込みしてください", variant: "destructive" });
        } finally { setIsGenerating(false); }
    };

    const confirmInvoice = async () => {
        if (!invoicePreview) return;
        const allocations = Object.fromEntries(invoicePreview.map(group => [group.customerId,
            group.payments.map(payment => ({ paymentId: payment.id, allocatedAmount: requestedAllocations[group.customerId]?.[payment.id] ?? 0 }))
                .filter(row => row.allocatedAmount > 0)]));
        await handleBulkAction("invoice", invoiceDateEdited ? invoiceIssueDate : undefined, allocations);
    };

    const handleMarkRead = async () => {
        if (!activeMessage) return;

        const res = await fetch(`/api/repairs/${activeMessage.repairId}/messages/read`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messageIds: [activeMessage.id] }) });
        if (!res.ok) {
            toast({
                title: "エラー",
                description: "既読にできませんでした",
                variant: "destructive",
            });
            return;
        }

        setActiveMessage(null);
        router.refresh();
    };

    return (
        <div className="space-y-4">
            {selectedIds.length > 0 && (
                <div className="flex flex-wrap items-center gap-2 p-4 bg-blue-50 border border-blue-200 rounded-md animate-in fade-in slide-in-from-top-2">
                    <span className="font-bold text-blue-700">{selectedIds.length}件選択中</span>
                    <div className="h-4 w-px bg-blue-300 mx-2" />
                    <Button size="sm" variant="outline" onClick={() => setIssueType("estimate")} disabled={isGenerating || tagLocked.current}>
                        <FileText className="mr-2 h-4 w-4" />
                        見積書作成
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setIssueType("delivery")} disabled={isGenerating || tagLocked.current}>
                        <Truck className="mr-2 h-4 w-4" />
                        納品書作成
                    </Button>
                    <Button size="sm" variant="outline" onClick={openInvoicePreview} disabled={isGenerating || tagLocked.current}>
                        <FileText className="mr-2 h-4 w-4" />
                        請求書作成
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => setIssueType("warranty")} disabled={isGenerating || tagLocked.current}>
                        <FileText className="mr-2 h-4 w-4" />保証書作成
                    </Button>
                    <Button size="sm" variant="outline" onClick={openTagPreview} disabled={isGenerating || tagLocked.current}>
                        NFCタグ割当解除
                    </Button>
                    <Button size="sm" onClick={openDeliveryPreview} disabled={isGenerating || tagLocked.current}>
                        選択案件を納品・返却完了にする
                    </Button>
                </div>
            )}

            <RepairListView repairs={repairs} selectedIds={selectedIds} tagLocked={tagLocked.current}
                toggleSelectAll={toggleSelectAll} setRepairSelected={setRepairSelected}
                toggleRepairSelected={toggleRepairSelected}
                openMessage={repair => {
                    const message = repair.customerMessages?.[0];
                    if (message) setActiveMessage({ ...message, repairId: repair.id, inquiryNumber: repair.inquiryNumber });
                }} />
            <Dialog open={deliveryPreview !== null} onOpenChange={open => !open && closeDeliveryPreview()}>
                <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
                    <DialogHeader><DialogTitle>一括納品・返却完了の確認</DialogTitle></DialogHeader>
                    <p className="text-sm">選択した{deliverySelectedIds.current.length}件の「作業完了」「キャンセル返却」「修理不可返却」を「納品済み」に変更し、実納品日とステータス履歴を記録します。返却履歴・返却見積・返金情報は保持されます。</p>
                    {!!deliveryPreview?.unissuedRepairIds.length && <div className="rounded border-2 border-amber-500 bg-amber-50 p-3 text-sm text-amber-950" role="alert">
                        <p className="font-bold">納品書が未発行の案件が{deliveryPreview.unissuedRepairIds.length}件あります</p>
                        <p>対象の問い合わせ番号: {deliveryPreview.rows.filter(row => deliveryPreview.unissuedRepairIds.includes(row.repairId)).map(row => row.inquiryNumber).join("、")}</p>
                        <label className="mt-2 flex items-center gap-2 font-semibold"><input type="checkbox" checked={acknowledgeUnissued} disabled={deliveryBusy}
                            onChange={event => setAcknowledgeUnissued(event.target.checked)} />納品書が未発行のまま納品・返却完了にすることを確認しました</label>
                    </div>}
                    <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={releaseOnDelivery} disabled={deliveryBusy}
                        onChange={event => setReleaseOnDelivery(event.target.checked)} />選択案件の有効なNFCタグ割当をすべて解除する</label>
                    <p className="text-sm">解除対象 {deliveryPreview?.eligibleCount ?? 0}件 / タグ未割当 {deliveryPreview?.skippedCount ?? 0}件。タグのUIDと割当履歴は保持されます。</p>
                    {!!deliveryPreview?.blockers.length && <p className="text-sm text-red-700">{deliveryPreview.blockers.join(" ")}</p>}
                    {releaseOnDelivery && deliveryPreview?.rows.some(row => row.status === "INVALID_ASSIGNMENT") &&
                        <p className="text-sm text-red-700">無効なNFCタグ割当があります。解除を選択したまま納品できません。</p>}
                    <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
                        {deliveryPreview?.rows.map(row => <li key={row.repairId} className="rounded border p-2">
                            {row.inquiryNumber} / 現在: {deliveryPreview.statusSnapshot.find(item => item.repairId === row.repairId)?.status} / {row.shortCode ?? "タグなし"} / {row.status === "READY" ? "有効な割当" : row.status === "NO_ACTIVE_ASSIGNMENT" ? "未割当" : "割当を確認してください"}
                        </li>)}
                    </ul>
                    <DialogFooter>
                        <Button variant="outline" onClick={closeDeliveryPreview} disabled={deliveryBusy}>戻る</Button>
                        <Button onClick={confirmDelivery} disabled={deliveryBusy || !deliveryPreview?.deliverable ||
                            (!!deliveryPreview?.unissuedRepairIds.length && !acknowledgeUnissued) ||
                            (releaseOnDelivery && !!deliveryPreview?.rows.some(row => row.status === "INVALID_ASSIGNMENT"))}>確認して納品済みにする</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            <Dialog open={tagPreview !== null} onOpenChange={open => !open && closeTagPreview()}>
                <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
                    <DialogHeader><DialogTitle>NFCタグ割当解除の確認</DialogTitle></DialogHeader>
                    <p className="text-sm">解除対象 {tagPreview?.eligibleCount ?? 0}件 / 未割当スキップ {tagPreview?.skippedCount ?? 0}件</p>
                    {tagPreview?.rows.some(row => row.status === "INVALID_ASSIGNMENT") &&
                        <p className="text-sm text-red-700">無効なタグ割当があります。解除できません。</p>}
                    <ul className="max-h-80 space-y-1 overflow-y-auto text-sm">
                        {tagPreview?.rows.map(row => <li key={row.repairId} className="rounded border p-2">
                            {row.inquiryNumber} / {row.shortCode ?? "タグなし"} / {row.status === "READY" ? "解除対象" : row.status === "NO_ACTIVE_ASSIGNMENT" ? "未割当・スキップ" : "確認が必要"}
                        </li>)}
                    </ul>
                    <DialogFooter>
                        <Button variant="outline" onClick={closeTagPreview} disabled={tagBusy}>戻る</Button>
                        <Button onClick={confirmTagRelease} disabled={tagBusy || !tagPreview?.releasable}>確認して解除</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
            <Dialog open={invoicePreview !== null} onOpenChange={(open) => !open && !isGenerating && setInvoicePreview(null)}>
                <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
                    <DialogHeader><DialogTitle>請求書と前受金の充当を確認</DialogTitle></DialogHeader>
                    <label className="text-sm">発行日（日本時間）<input type="date" className="ml-2 rounded border px-2 py-1" value={invoiceIssueDate} onChange={event => { setInvoiceIssueDate(event.target.value); setInvoiceDateEdited(true); }} /></label>
                    <div className="space-y-5 text-sm">
                        {invoicePreview?.map((group, index) => {
                            const applied = group.payments.reduce((sum, payment) => sum + (requestedAllocations[group.customerId]?.[payment.id] ?? 0), 0);
                             const rate = invoiceDiscountRates[group.customerId];
                             const amounts = bulkInvoiceAmounts[index]?.amounts;
                             const amountError = bulkInvoiceAmounts[index]?.error;
                             return <section key={group.customerId} className="space-y-2 rounded border p-3">
                                <h3 className="font-semibold">{group.customerName}（{group.isB2C ? "一般" : "業者"}）</h3>
                                <p>修理: {group.repairs.map(repair => repair.inquiryNumber).join("、")}</p>
                                     {!group.isB2C && <><label className="block">請求書の割引率（%） <input type="number" min="0" max="100" step="0.01" className="w-24 rounded border p-1" value={rate === "" || rate == null || !Number.isFinite(rate) ? "" : rate / 100} onChange={event => setInvoiceDiscountRates(previous => ({ ...previous, [group.customerId]: percentInputToBps(event.target.value) }))} /></label>
                                     {group.preOctoberDeliveryCount > 0 && <p className="rounded bg-amber-50 p-2 text-amber-900">2026年9月以前の納品 {group.preOctoberDeliveryCount}件。旧2%の適用を納品日と契約条件で確認してください。<button type="button" className="ml-2 underline" onClick={() => setInvoiceDiscountRates(previous => ({ ...previous, [group.customerId]: 200 }))}>2%を設定</button></p>}
                                     {amounts && <p>割引前小計 ¥{amounts.discountBasisAmount.toLocaleString()} − 割引 ¥{amounts.discountAmount.toLocaleString()} = 割引後小計 ¥{amounts.totalAmount.toLocaleString()} / 消費税 ¥{amounts.taxAmount.toLocaleString()} / 送料 ¥{amounts.shippingFeeAmount.toLocaleString()}</p>}
                                 </>}
                                 {group.goodsSubtotal > 0 && <p>物品（税抜） ¥{group.goodsSubtotal.toLocaleString()}（割引前小計に含む）</p>}
                                 {amountError ? <p className="text-red-700">{amountError}</p>
                                    : <p>請求総額（税込・送料込）: ¥{(amounts?.grossTotalAmount ?? group.gross).toLocaleString()}</p>}
                                {group.isB2C && <>
                                    <p>受領済み前受金: ¥{group.receivedPrepaymentAmount.toLocaleString()}</p>
                                    <p>利用可能前受金: ¥{group.availablePrepaymentAmount.toLocaleString()}</p>
                                    {group.payments.length === 0 && <p>利用可能な前受金はありません。</p>}
                                    {group.payments.map(payment => <label key={payment.id} className="flex flex-wrap items-center justify-between gap-2 rounded bg-slate-50 p-2">
                                        <span>前受金 #{payment.id} / 修理 #{payment.repairId} / {payment.purpose} / 入金 ¥{payment.receivedAmount.toLocaleString()} / 利用可能 ¥{payment.availableAmount.toLocaleString()} / {payment.paidAt ? new Date(payment.paidAt).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo" }) : "入金日未設定"}</span>
                                        <input type="number" min={0} max={Math.min(payment.availableAmount, group.gross)} step={1}
                                            className="w-28 rounded border p-1 text-right" aria-label={`前受金 ${payment.id} の充当額`}
                                            value={requestedAllocations[group.customerId]?.[payment.id] ?? 0}
                                            onChange={event => setRequestedAllocations(previous => ({ ...previous, [group.customerId]: {
                                                ...previous[group.customerId], [payment.id]: Number(event.target.value),
                                            } }))} />
                                    </label>)}
                                    <p>今回充当: ¥{applied.toLocaleString()}</p>
                                    <p>今回請求額: ¥{(group.gross - applied).toLocaleString()}</p>
                                    {(applied > group.gross || group.payments.some(payment => {
                                        const amount = requestedAllocations[group.customerId]?.[payment.id] ?? 0;
                                        return !Number.isSafeInteger(amount) || amount < 0 || amount > payment.availableAmount;
                                    })) && <p className="text-red-700">充当額を利用可能額と請求総額の範囲にしてください。</p>}
                                </>}
                            </section>;
                        })}
                    </div>
                    <DialogFooter><Button variant="outline" onClick={() => setInvoicePreview(null)} disabled={isGenerating}>戻る</Button>
                         <Button onClick={confirmInvoice} disabled={isGenerating || !invoiceIssueDate || bulkInvoiceAmounts.some(result => result?.error) || invoicePreview?.some(group => {
                             const rate = invoiceDiscountRates[group.customerId];
                             if (!group.isB2C && (rate === "" || !Number.isInteger(rate) || rate < 0 || rate > 10000)) return true;
                            const amounts = group.payments.map(payment => requestedAllocations[group.customerId]?.[payment.id] ?? 0);
                            return amounts.some((amount, index) => !Number.isSafeInteger(amount) || amount < 0 || amount > group.payments[index].availableAmount)
                                || amounts.reduce((sum, amount) => sum + amount, 0) > group.gross;
                        })}>この内容で請求書を作成</Button></DialogFooter>
                </DialogContent>
            </Dialog>
            <IssuedDateDialog open={issueType === "estimate" || issueType === "warranty"} title={`${issueType === "estimate" ? "見積書" : "保証書"}の発行を確認`} busy={isGenerating}
                onClose={() => setIssueType(null)} onConfirm={date => { if (issueType) void handleBulkAction(issueType, date); }} />
            <DeliveryIssueDialog open={issueType === "delivery"} busy={isGenerating} repairs={deliveryRepairs} customerType={deliveryCustomerDefault ? "business" : null} customerDefault={deliveryCustomerDefault} onClose={() => setIssueType(null)} onConfirm={(date, shipping, goods) => void handleBulkAction("delivery", date, undefined, shipping, goods)} />
            <Dialog open={!!activeMessage} onOpenChange={(open) => !open && setActiveMessage(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>お客様コメント</DialogTitle>
                    </DialogHeader>
                    {activeMessage && (
                        <div className="space-y-3">
                            <div className="text-xs text-slate-500">
                                {activeMessage.inquiryNumber} / {activeMessage.createdAt.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}
                            </div>
                            <div className="whitespace-pre-wrap rounded border bg-slate-50 p-3 text-sm">
                                {activeMessage.body}
                            </div>
                        </div>
                    )}
                    <DialogFooter>
                        {activeMessage && (
                            <Link href={repairCommentsUrl(activeMessage.repairId, activeMessage.id)}>
                                <Button variant="outline">詳細を開く</Button>
                            </Link>
                        )}
                        <Button onClick={handleMarkRead}>既読にする</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
