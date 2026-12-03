"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ConsolidatedInvoicePanel } from "@/components/invoices/ConsolidatedInvoicePanel";
import { PostalInvoiceBatchPrint } from "@/components/invoices/PostalInvoiceBatchPrint";
import { b2bPaymentDueDate, parseBillingMonth } from "@/lib/b2b-billing-month";
import { IssuedDateDialog } from "@/components/documents/IssuedDateDialog";
import { fullGoodsNoteSelectionMessage, incompleteGoodsNoteIds, summarizeB2BInvoicePreview } from "@/lib/b2b-invoice-preview";
import { percentInputToBps } from "@/lib/b2b-invoice-discount";
import B2BDiscountSettings from "@/components/invoices/B2BDiscountSettings";
import OctoberCorrection from "@/components/invoices/OctoberCorrection";

type Partner = {
    id: number;
    name: string;
    companyName: string | null;
    prefix: string | null;
    invoiceDiscountOverrideBps: number | null;
};

type PreviewRepair = {
    id: number;
    inquiryNumber: string;
    partnerRef: string | null;
    endUserName: string | null;
    deliveryDate: string;
    slipNumber: string;
    deliveryNoteId: number | null;
    shippingFee: number | null;
    goodsSubtotalAmount?: number;
    deliveryRepairCount?: number;
    watch: { brand: string; model: string; ref: string };
    subtotal: number;
    pricingTaxMode?: string;
};

type Invoice = {
    id: number;
    invoiceNumber: string;
    issuedDate: string;
    totalAmount: number;
    taxAmount: number;
    grossTotalAmount: number;
    status: string;
    paymentStatus?: "paid" | "pending" | "unpaid" | "void";
    paymentDueDate: string | null;
    customer: { id: number; name: string; companyName: string | null };
    billingCustomerId: number | null;
    billingCustomer: { id: number; name: string; companyName: string | null } | null;
    repairs: { id: number }[];
};

// 現在の月を "YYYY-MM" 形式で返す
function currentMonth() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function fmtDate(iso: string) {
    return new Date(iso).toLocaleDateString("ja-JP", {
        year: "numeric", month: "2-digit", day: "2-digit",
        timeZone: "Asia/Tokyo",
    });
}

function invoiceStatusLabel(status: string) {
    if (status === "paid") return "入金済み";
    if (status === "pending") return "決済処理中";
    if (status === "void" || status === "canceled") return "取消済み";
    return "未入金";
}

function invoiceStatusClass(status: string) {
    if (status === "paid") return "bg-green-100 text-green-700";
    if (status === "pending") return "bg-blue-100 text-blue-700";
    if (status === "void" || status === "canceled") return "bg-red-100 text-red-700";
    return "bg-yellow-100 text-yellow-700";
}

export default function InvoicesPage() {
    const router = useRouter();

    // --- 左ペイン: 請求書一覧 ---
    const [invoices, setInvoices] = useState<Invoice[]>([]);
    const [showHistory, setShowHistory] = useState(false);

    // --- 右ペイン: 新規作成フォーム ---
    const [partners, setPartners] = useState<Partner[]>([]);
    const [selectedPartnerId, setSelectedPartnerId] = useState<number | "">("");
    const [selectedMonth, setSelectedMonth] = useState(currentMonth());
    const [previews, setPreviews] = useState<PreviewRepair[] | null>(null);
    const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
    const [loading, setLoading] = useState(false);
    const [previewLoading, setPreviewLoading] = useState(false);
    const [error, setError] = useState("");
    const [issueDialogOpen, setIssueDialogOpen] = useState(false);
    const [standardRateBps, setStandardRateBps] = useState<number | null>(null);
    const [settingsError, setSettingsError] = useState("");
    const [discountRateBps, setDiscountRateBps] = useState<number | "">("");
    const [discountSettingsOpen, setDiscountSettingsOpen] = useState(false);
    const [octoberOpen, setOctoberOpen] = useState(false);
    const [octoberActivated, setOctoberActivated] = useState(false);

    useEffect(() => { if (window.location.hash === "#discount-settings") setDiscountSettingsOpen(true); }, []);

    useEffect(() => {
        fetch("/api/invoices")
            .then((r) => r.json())
            .then(setInvoices);
        fetch("/api/partners")
            .then((r) => r.json())
            .then((data) => setPartners(data.partners || []));
        fetch("/api/settings/b2b-invoice-discount").then(async r => {
            if (!r.ok) throw new Error("割引率の設定を取得できませんでした。");
            const data = await r.json();
            if (!Number.isInteger(data.standardRateBps) || data.standardRateBps < 0 || data.standardRateBps > 10000) {
                throw new Error("割引率の設定が不正です。");
            }
            setStandardRateBps(data.standardRateBps);
        }).catch(e => setSettingsError(e instanceof Error ? e.message : "割引率の設定を取得できませんでした。"));
    }, []);

    // 取引先または月が変わったらプレビューをリセット
    useEffect(() => {
        setPreviews(null);
        setSelectedIds(new Set());
    }, [selectedPartnerId, selectedMonth]);

    useEffect(() => {
        setDiscountRateBps(standardRateBps === null ? "" : partners.find(p => p.id === selectedPartnerId)?.invoiceDiscountOverrideBps ?? standardRateBps);
    }, [partners, selectedPartnerId, standardRateBps]);

    async function loadPreview() {
        if (!selectedPartnerId || !selectedMonth) return;
        setPreviewLoading(true);
        setError("");
        try {
            const res = await fetch(
                `/api/invoices/preview?customerId=${selectedPartnerId}&month=${selectedMonth}`
            );
            const data = await res.json();
            if (!res.ok || !Array.isArray(data)) {
                throw new Error(typeof data?.error === "string" ? data.error : "修理案件の取得に失敗しました");
            }
            setPreviews(data);
            setSelectedIds(new Set(data.map((r: PreviewRepair) => r.id)));
        } catch (error) {
            setPreviews(null);
            setSelectedIds(new Set());
            setError(error instanceof Error ? error.message : "修理案件の取得に失敗しました");
        } finally {
            setPreviewLoading(false);
        }
    }

    function toggleRepair(id: number) {
        setSelectedIds((prev) => {
            const next = new Set(prev);
            next.has(id) ? next.delete(id) : next.add(id);
            return next;
        });
    }

    async function createInvoice(issuedDate?: string) {
        if (!selectedPartnerId || selectedIds.size === 0 || total === null || standardRateBps === null || settingsError) return;
        setLoading(true);
        setError("");
        try {
            const res = await fetch("/api/invoices", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    customerId: selectedPartnerId,
                    repairIds: Array.from(selectedIds),
                    billingMonth: selectedMonth,
                    issuedDate,
                    discountRateBps,
                }),
            });
            if (!res.ok) {
                const e = await res.json();
                setError(e.error || "請求書の作成に失敗しました");
                return;
            }
            const invoice = await res.json();
            setIssueDialogOpen(false);
            router.push(`/documents/invoice/${invoice.id}`);
        } catch {
            setError("請求書の作成に失敗しました");
        } finally {
            setLoading(false);
        }
    }

    const selectedPreviews = previews?.filter((r) => selectedIds.has(r.id)) || [];
    const goodsNotes = new Map(selectedPreviews.filter(row => row.goodsSubtotalAmount && row.deliveryNoteId !== null)
        .map(row => [row.deliveryNoteId, row]));
    const incompleteGoodsNotes = incompleteGoodsNoteIds(selectedPreviews);
    const selectedModes = new Set(selectedPreviews.map(row => row.pricingTaxMode ?? "EXCLUSIVE"));
    const mixedModes = selectedModes.size > 1;
    const validDiscountRate = discountRateBps !== "" && Number.isInteger(discountRateBps) && discountRateBps >= 0 && discountRateBps <= 10000;
    let summaryError = "";
    let summary = summarizeB2BInvoicePreview([]);
    if (!mixedModes) {
        try { summary = summarizeB2BInvoicePreview(selectedPreviews, validDiscountRate ? discountRateBps : 0); }
        catch (error) { summaryError = error instanceof Error ? error.message : "請求金額を確認してください"; }
    }
    const { subtotal, discountBasisAmount, discountAmount, netSubtotal, tax, shippingFeeAmount, unconfirmedNoteIds } = summary;
    const total = mixedModes || !validDiscountRate || summaryError ? null : summary.total;
    const inclusivePreview = selectedModes.has("INCLUSIVE");
    const preOctoberDeliveries = selectedPreviews.filter(row => new Date(row.deliveryDate).getTime() < Date.parse("2026-09-30T15:00:00Z"));

    const selectedPartner = partners.find((p) => p.id === selectedPartnerId);
    const hiddenCount = invoices.filter((inv) => inv.status === "void" || inv.status === "canceled").length;
    const visibleInvoices = showHistory ? invoices : invoices.filter((inv) => inv.status !== "void" && inv.status !== "canceled");

    return (
        <div className="min-h-screen bg-gray-50">
            <div className="max-w-7xl mx-auto px-4 py-8">
                {/* ヘッダー */}
                <div className="flex items-center justify-between mb-8">
                    <div>
                        <Link href="/repairs" className="text-sm text-blue-600 hover:underline mb-1 block">
                            ← 修理一覧へ
                        </Link>
                        <h1 className="text-2xl font-bold text-gray-800">請求書管理</h1>
                    </div>
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
                    {/* 左ペイン: 発行済み請求書一覧 */}
                    <div>
                        <h2 className="text-lg font-semibold text-gray-700 mb-4">発行済み請求書</h2>
                        {hiddenCount > 0 && <button type="button" className="mb-3 text-sm text-gray-600 underline hover:text-gray-800" aria-pressed={showHistory} onClick={() => setShowHistory(value => !value)}>
                            {showHistory ? "取消済みの履歴を隠す" : `取消済みの履歴を表示（${hiddenCount}件）`}
                        </button>}
                        {visibleInvoices.length === 0 ? (
                            <p className="text-gray-400 text-sm bg-white rounded-lg p-6 border border-gray-200">
                                {invoices.length === 0 ? "まだ請求書がありません" : "表示中の請求書はありません。取消済みの履歴を表示できます。"}
                            </p>
                        ) : (
                            <div className="space-y-3">
                                {visibleInvoices.map((inv) => (
                                    <Link
                                        key={inv.id}
                                        href={`/documents/invoice/${inv.id}`}
                                        className="block bg-white border border-gray-200 rounded-lg p-4 hover:border-blue-400 hover:shadow-sm transition-all"
                                    >
                                        <div className="flex justify-between items-start">
                                            <div>
                                                <span className="font-mono font-semibold text-blue-700">
                                                    {inv.invoiceNumber.startsWith("ARCHIVED-202610-") ? inv.invoiceNumber.replace("ARCHIVED-202610-", "") : inv.invoiceNumber}
                                                </span>
                                                {inv.invoiceNumber.startsWith("ARCHIVED-202610-") && <span className="ml-2 text-xs text-red-700">旧版・取消済み</span>}
                                                <span className="ml-2 text-gray-600 text-sm">
                                                    {inv.customer.companyName || inv.customer.name}
                                                </span>
                                                {inv.billingCustomerId && inv.billingCustomerId !== inv.customer.id && inv.billingCustomer &&
                                                    <span className="ml-2 text-blue-700 text-sm">請求先: {inv.billingCustomer.companyName || inv.billingCustomer.name}</span>}
                                            </div>
                                            <span
                                                className={`text-xs px-2 py-0.5 rounded-full font-medium ${invoiceStatusClass(inv.status === "void" || inv.status === "canceled" ? inv.status : inv.paymentStatus ?? inv.status)}`}
                                            >
                                                {invoiceStatusLabel(inv.status === "void" || inv.status === "canceled" ? inv.status : inv.paymentStatus ?? inv.status)}
                                            </span>
                                        </div>
                                        <div className="mt-2 flex gap-4 text-xs text-gray-500">
                                            <span>発行: {fmtDate(inv.issuedDate)}</span>
                                            <span>修理 {inv.repairs.length}件</span>
                                            <span className="font-semibold text-gray-700">
                                                ¥{inv.grossTotalAmount.toLocaleString()}
                                            </span>
                                        </div>
                                    </Link>
                                ))}
                            </div>
                        )}
                    </div>

                    {/* 右ペイン: 新規作成 */}
                    <div className="bg-white border border-gray-200 rounded-xl p-6 shadow-sm">
                        <h2 className="text-lg font-semibold text-gray-700 mb-6">月次請求書を新規作成</h2>

                        {/* ① 取引先選択 */}
                        <div className="mb-4">
                            <label className="block text-sm font-medium text-gray-600 mb-1">
                                取引先（法人パートナー）
                            </label>
                            <select
                                value={selectedPartnerId}
                                onChange={(e) =>
                                    setSelectedPartnerId(e.target.value ? Number(e.target.value) : "")
                                }
                                className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                            >
                                <option value="">-- 取引先を選択 --</option>
                                {partners.map((p) => (
                                    <option key={p.id} value={p.id}>
                                        [{p.prefix || "?"}] {p.companyName || p.name}
                                    </option>
                                ))}
                            </select>
                        </div>

                        {/* ② 対象月選択 */}
                        <div className="mb-4">
                            <label className="block text-sm font-medium text-gray-600 mb-1">
                                対象月（納品日基準）
                            </label>
                            <input
                                type="month"
                                value={selectedMonth}
                                onChange={(e) => setSelectedMonth(e.target.value)}
                                className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                        </div>

                        {/* ③ 修理案件取得ボタン */}
                        <button
                            onClick={loadPreview}
                            disabled={!selectedPartnerId || !selectedMonth || previewLoading}
                            className="w-full mb-6 bg-gray-100 hover:bg-gray-200 text-gray-700 font-medium py-2 rounded-lg text-sm transition-colors disabled:opacity-40"
                        >
                            {previewLoading ? "取得中..." : "対象案件を確認する"}
                        </button>
                        {settingsError && <p className="mb-4 text-sm text-red-600">{settingsError} 請求書を発行できません。</p>}
                        {error && <p className="mb-4 text-sm text-red-600">{error}</p>}

                        {/* ③ 修理案件プレビュー */}
                        {previews !== null && (
                            <>
                                {previews.length === 0 ? (
                                    <p className="text-sm text-gray-400 text-center py-4 bg-gray-50 rounded-lg mb-6">
                                        {selectedMonth.replace("-", "年")}月の納品済み未請求案件はありません
                                    </p>
                                ) : (
                                    <div className="mb-6">
                                        <div className="flex items-center justify-between mb-2">
                                            <span className="text-sm font-medium text-gray-600">
                                                対象案件（{previews.length}件）
                                            </span>
                                            <button
                                                className="text-xs text-blue-500 hover:underline"
                                                onClick={() =>
                                                    setSelectedIds(
                                                        selectedIds.size === previews.length
                                                            ? new Set()
                                                            : new Set(previews.map((r) => r.id))
                                                    )
                                                }
                                            >
                                                {selectedIds.size === previews.length ? "全解除" : "全選択"}
                                            </button>
                                        </div>
                                        <div className="border border-gray-200 rounded-lg overflow-hidden">
                                            <table className="w-full text-xs">
                                                <thead className="bg-gray-50 text-gray-500">
                                                    <tr>
                                                        <th className="w-8 px-2 py-2"></th>
                                                        <th className="px-2 py-2 text-left">管理No</th>
                                                        <th className="px-2 py-2 text-left">時計</th>
                                                        <th className="px-2 py-2 text-left">納品日</th>
                                                        <th className="px-2 py-2 text-right">金額{inclusivePreview ? "(税込)" : "(税抜)"}</th>
                                                    </tr>
                                                </thead>
                                                <tbody>
                                                    {previews.map((r) => (
                                                        <tr
                                                            key={r.id}
                                                            className={`border-t border-gray-100 cursor-pointer hover:bg-blue-50 ${
                                                                selectedIds.has(r.id) ? "bg-blue-50" : ""
                                                            }`}
                                                            onClick={() => toggleRepair(r.id)}
                                                        >
                                                            <td className="px-2 py-2 text-center">
                                                                <input
                                                                    type="checkbox"
                                                                    checked={selectedIds.has(r.id)}
                                                                    onChange={() => toggleRepair(r.id)}
                                                                    onClick={(e) => e.stopPropagation()}
                                                                    className="accent-blue-600"
                                                                />
                                                            </td>
                                                            <td className="px-2 py-2 font-mono text-blue-700">
                                                                {r.inquiryNumber}
                                                                {r.partnerRef && (
                                                                    <span className="text-gray-400 ml-1">
                                                                        ({r.partnerRef})
                                                                    </span>
                                                                )}
                                                            </td>
                                                            <td className="px-2 py-2">
                                                                <div>{r.watch.brand} {r.watch.model}</div>
                                                                {r.endUserName && (
                                                                    <div className="text-gray-400">{r.endUserName}</div>
                                                                )}
                                                            </td>
                                                            <td className="px-2 py-2 text-gray-500">
                                                                {fmtDate(r.deliveryDate)}
                                                            </td>
                                                            <td className="px-2 py-2 text-right">
                                                                ¥{r.subtotal.toLocaleString()}
                                                            </td>
                                                        </tr>
                                                    ))}
                                                </tbody>
                                            </table>
                                        </div>

                                        {/* 金額サマリー */}
                                        {preOctoberDeliveries.length > 0 && <div className="mt-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                                            2026年9月以前の納品が{preOctoberDeliveries.length}件あります。旧割引率2%の対象か、納品日と契約条件を確認してください。対象月だけで税・割引条件を確定しないでください。
                                            <button type="button" className="ml-2 underline" onClick={() => setDiscountRateBps(200)}>この請求書に2%を設定</button>
                                        </div>}
                                        {!summaryError && <div className="mt-3 bg-gray-50 rounded-lg px-4 py-3 text-sm">
                                            {(inclusivePreview || goodsNotes.size > 0) && <div className="flex justify-between text-gray-500">
                                                <span>修理明細計（{inclusivePreview ? "税込" : "税抜"}・{selectedIds.size}件）</span>
                                                <span>¥{subtotal.toLocaleString()}</span>
                                            </div>}
                                            {[...goodsNotes.values()].map(note => <div key={note.deliveryNoteId} className="flex justify-between text-gray-500">
                                                <span>{note.slipNumber} 物品（税抜）</span>
                                                <span>¥{note.goodsSubtotalAmount!.toLocaleString()}</span>
                                            </div>)}
                                            <div className="flex justify-between text-gray-500"><span>割引前小計（税抜）</span><span>¥{discountBasisAmount.toLocaleString()}</span></div>
                                            <label className="flex justify-between text-gray-500">請求書の割引率（%）
                                                <input type="number" min="0" max="100" step="0.01" className="w-24 rounded border px-2 text-right" value={discountRateBps === "" || !Number.isFinite(discountRateBps) ? "" : discountRateBps / 100}
                                                    onChange={e => setDiscountRateBps(percentInputToBps(e.target.value))} />
                                            </label>
                                            <div className="flex justify-between text-gray-500">
                                                <span>割引額（税抜）</span><span>-¥{discountAmount.toLocaleString()}</span>
                                            </div>
                                            <div className="flex justify-between text-gray-500">
                                                <span>割引後小計（税抜）</span><span>¥{netSubtotal.toLocaleString()}</span>
                                            </div>
                                            <div className="flex justify-between text-gray-500">
                                                 <span>{inclusivePreview && goodsNotes.size === 0 ? "内消費税（10%）" : "消費税（10%）"}</span>
                                                <span>¥{tax.toLocaleString()}</span>
                                            </div>
                                            <div className="flex justify-between text-gray-500">
                                                <span>送料（税込・納品書ごとに1回）</span>
                                                <span>{total === null ? "未確定" : `¥${shippingFeeAmount.toLocaleString()}`}</span>
                                            </div>
                                            <div className="flex justify-between font-bold text-gray-800 mt-1 pt-1 border-t border-gray-200">
                                                <span>合計請求額</span>
                                                <span>{total === null ? "未確定" : `¥${total.toLocaleString()}`}</span>
                                            </div>
                                        </div>}
                                        {summaryError && <p className="mt-3 text-sm text-red-700">{summaryError}</p>}
                                        {mixedModes && <p className="mt-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">税表示方式が異なる見積は同じ請求書にまとめられません。</p>}
                                        {incompleteGoodsNotes.length > 0 && <p className="mt-3 text-sm text-amber-900">{fullGoodsNoteSelectionMessage}。 {incompleteGoodsNotes.map(id => goodsNotes.get(id)?.slipNumber).join("、")}</p>}
                                        {!validDiscountRate && <p className="mt-3 text-sm text-red-600">割引率は0〜100%の0.01%単位で入力してください。</p>}
                                        {unconfirmedNoteIds.length > 0 && <p className="mt-3 rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
                                            選択中の納品書の送料が未確定です。先に送料を確定してください: {unconfirmedNoteIds.map((id, index) => <span key={id}>{index > 0 ? "、" : ""}<Link className="underline" href={`/documents/delivery/${id}`}>納品書 #{id}</Link></span>)}
                                        </p>}
                                    </div>
                                )}

                                {/* ④ 支払期限・発行ボタン */}
                                {selectedIds.size > 0 && (
                                    <>
                                        <div className="mb-4">
                                            <span className="block text-sm font-medium text-gray-600 mb-1">支払期限（対象月の翌月末）</span>
                                            <span className="text-sm text-gray-800">
                                                {parseBillingMonth(selectedMonth) ? fmtDate(b2bPaymentDueDate(selectedMonth).toISOString()) : "対象月を選択してください"}
                                            </span>
                                        </div>

                                        <button
                                            onClick={() => setIssueDialogOpen(true)}
                                            disabled={loading || total === null || standardRateBps === null || !!settingsError}
                                            className="w-full bg-blue-600 hover:bg-blue-700 text-white font-bold py-3 rounded-lg text-sm transition-colors disabled:opacity-50"
                                        >
                                            {loading
                                                ? "作成中..."
                                                : `${selectedPartner?.companyName || selectedPartner?.name} 宛 請求書を発行`}
                                        </button>
                                    </>
                                )}
                            </>
                        )}
                    </div>
                </div>
                <PostalInvoiceBatchPrint />
                <ConsolidatedInvoicePanel />
                <details id="discount-settings" open={discountSettingsOpen} onToggle={event => setDiscountSettingsOpen(event.currentTarget.open)} className="mt-8 rounded-lg border border-gray-200 bg-white p-5">
                    <summary className="cursor-pointer font-semibold">B2B請求書の標準割引率設定</summary>
                    <B2BDiscountSettings standardRateBps={standardRateBps} onSaved={setStandardRateBps} />
                </details>
                {!octoberActivated && <details className="mt-4 rounded-lg border border-gray-200 bg-white p-5" onToggle={event => setOctoberOpen(event.currentTarget.open)}>
                    <summary className="cursor-pointer font-semibold">2026年10月の発行済み請求書訂正</summary>
                    {octoberOpen && <OctoberCorrection onActivated={() => setOctoberActivated(true)} />}
                </details>}
            </div>
            <IssuedDateDialog open={issueDialogOpen} title="請求書の発行を確認" busy={loading}
                onClose={() => setIssueDialogOpen(false)} onConfirm={date => void createInvoice(date)} />
        </div>
    );
}
