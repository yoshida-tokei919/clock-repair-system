"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { RepairCompletionNoticePanel } from "./RepairCompletionNoticePanel";
import { IntakeShippingDecisionPanel } from "./IntakeShippingDecisionPanel";
import { RepairDeliveryRequestPanel } from "./RepairDeliveryRequestPanel";
import { RepairAiBriefPanel } from "./RepairAiBriefPanel";

type Classification = { scope: "WATCHES" | "COMMON" | "UNASSIGNED"; source: "AI" | "MANUAL"; confidence: string | null; confirmedAt: string | null; watchIds: number[] } | null;
type Message = { id: number; inquiryId: number; editable: boolean; direction: "INBOUND" | "OUTBOUND"; messageType: "TEXT" | "IMAGE" | "FILE" | "OTHER"; body: string | null; receivedAt: string | null; sentAt: string | null; createdAt: string; status: string; classification: Classification; relatedRepairIds: number[]; relatedToCurrentRepair: boolean; files: { id: number; mimeType: string | null; width: number | null; height: number | null; uploadStatus: string }[] };
type UnclassifiedMessage = Pick<Message, "id" | "inquiryId" | "messageType" | "body" | "receivedAt" | "createdAt" | "files">;
type Pending = { text: string; status: "APPROVED" | "CLAIMED" | "PRE_SEND_FAILED" | "POST_UNCONFIRMED"; approvedAt: string; createdAt: string; relatedRepairIds: number[]; relatedToCurrentRepair: boolean };
type Payload = { available: boolean; customerId: number; sourceInquiryId: number | null; promotedAt: string | null; originAiSummary: { inquiryId: number; status: string; summary: string; firstReceivedAt: string; lastReceivedAt: string; analysisCompletedAt: string | null } | null; aiBrief: { id: number; modelProvider: string; modelName: string; promptVersion: string; summary: string | null; unresolvedItems: unknown; customerRequirements: unknown; decisions: unknown; replyDraft: string | null; createdAt: string; stale: boolean } | null; sendAvailable: boolean; mappingVerifiedAt: string | null; messages: Message[]; unclassifiedMessages: UnclassifiedMessage[]; hasEarlierUnclassifiedMessages: boolean; pendingOutboxes: Pending[]; siblingRepairs: { repairId: number; position: number; label: string | null; inquiryNumber: string | null }[]; watchOptions: { id: number; position: number; label: string | null }[]; hasEarlierMessages: boolean };
type Item = { kind: "message"; key: string; sortTie: number; at: string; relatedToCurrentRepair: boolean; message: Message } | { kind: "outbox"; key: string; sortTie: number; at: string; relatedToCurrentRepair: boolean; outbox: Pending };

const statusLabels: Record<Pending["status"], string> = { APPROVED: "送信待ち", CLAIMED: "送信処理中", PRE_SEND_FAILED: "送信前エラー", POST_UNCONFIRMED: "送信確認中" };
const displayTime = (value: string) => new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(value));

export function RepairLineConversation({ repairId }: { repairId: number }) {
  const [payload, setPayload] = useState<Payload | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [sending, setSending] = useState(false);
  const intentRef = useRef<{ text: string; idempotencyKey: string } | null>(null);
  const requestRef = useRef<AbortController | null>(null);
  const requestVersion = useRef(0);
  const mutationCountRef = useRef(0);
  const hasPayloadRef = useRef(false);

  const refresh = useCallback(async (background = false) => {
    if (background && (document.visibilityState !== "visible" || requestRef.current || mutationCountRef.current > 0)) return;
    requestRef.current?.abort();
    const controller = new AbortController();
    const version = ++requestVersion.current;
    requestRef.current = controller;
    if (!background) { setLoading(true); setError(null); }
    try {
      const response = await fetch(`/api/repairs/${repairId}/line`, { cache: "no-store", signal: controller.signal });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "LINE履歴を読み込めませんでした。");
      if (controller.signal.aborted || version !== requestVersion.current) return;
      setPayload(data);
      hasPayloadRef.current = true;
    } catch (cause) {
      if (!background && !controller.signal.aborted && version === requestVersion.current) setError(cause instanceof Error ? cause.message : "LINE履歴を読み込めませんでした。");
    } finally {
      if (version === requestVersion.current) {
        requestRef.current = null;
        if (!background) setLoading(false);
      }
    }
  }, [repairId]);
  useEffect(() => {
    let timer: number | null = null;
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        void refresh(hasPayloadRef.current);
        timer = window.setInterval(() => { void refresh(true); }, 30_000);
      } else {
        if (timer !== null) window.clearInterval(timer);
        timer = null;
        requestRef.current?.abort();
        requestRef.current = null;
        requestVersion.current++;
        setLoading(false);
      }
    };
    onVisibilityChange();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      if (timer !== null) window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      requestRef.current?.abort();
      requestRef.current = null;
      requestVersion.current++;
      hasPayloadRef.current = false;
    };
  }, [refresh]);

  const pauseRefresh = () => {
    mutationCountRef.current++;
    requestRef.current?.abort();
    requestRef.current = null;
    requestVersion.current++;
    setLoading(false);
  };

  const timeline: Item[] = payload ? [
    ...payload.messages.map((message) => ({ kind: "message" as const, key: `message-${message.id}`, sortTie: message.id, at: message.receivedAt ?? message.sentAt ?? message.createdAt, relatedToCurrentRepair: message.relatedToCurrentRepair, message })),
    ...payload.pendingOutboxes.map((outbox, index) => ({ kind: "outbox" as const, key: `outbox-${outbox.approvedAt}-${index}`, sortTie: index, at: outbox.approvedAt, relatedToCurrentRepair: outbox.relatedToCurrentRepair, outbox })),
  ].sort((a, b) => {
    const time = new Date(a.at).getTime() - new Date(b.at).getTime();
    if (time !== 0) return time;
    if (a.kind !== b.kind) return a.kind === "message" ? -1 : 1;
    return a.sortTie - b.sortTie;
  }) : [];

  async function send() {
    if (!payload?.sendAvailable || !replyText.trim() || replyText.length > 5000 || sending) return;
    let intent = intentRef.current;
    if (!intent || intent.text !== replyText) intent = intentRef.current = { text: replyText, idempotencyKey: crypto.randomUUID() };
    setSending(true); setError(null); setNotice(null);
    pauseRefresh();
    try {
      const response = await fetch(`/api/repairs/${repairId}/line`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(intent) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "LINE送信待ちを作成できませんでした。");
      setReplyText(""); intentRef.current = null;
      setNotice("LINE送信待ちに追加しました。実際の送信確認はまだ完了していません。");
      await refresh();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "LINE送信待ちを作成できませんでした。"); }
    finally { mutationCountRef.current--; setSending(false); }
  }

  const repairLabel = (id: number) => {
    const option = payload?.siblingRepairs.find((repair) => repair.repairId === id);
    return option ? `時計${option.position}${option.label ? `・${option.label}` : ""}${option.inquiryNumber ? ` (${option.inquiryNumber})` : ""}` : `Repair #${id}`;
  };

  return <section className="space-y-4 p-4">
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div><h2 className="text-lg font-bold">LINE</h2><p className="text-sm text-zinc-600">この修理に関連付けられたLINEのやり取りです。送信待ちは送信済みの証明ではありません。</p></div>
      <Button type="button" variant="outline" size="sm" onClick={() => void refresh()} disabled={loading}>更新</Button>
    </div>
    {error && <p className="rounded border border-red-200 bg-red-50 p-3 text-sm text-red-700">{error}</p>}
    {notice && <p className="rounded border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">{notice}</p>}
    <RepairCompletionNoticePanel repairId={repairId} />
    <IntakeShippingDecisionPanel repairId={repairId} />
    <RepairDeliveryRequestPanel repairId={repairId} />
    {loading && !payload && <p className="text-sm text-zinc-500">LINE履歴を読み込んでいます…</p>}
    {payload && !payload.available && <p className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">この修理に関連付けられたLINEのやり取りはありません。</p>}
    {payload && <Link className="text-sm text-blue-700 underline" href={`/customers/${payload.customerId}/communications`}>このお客様とのLINE履歴全体を見る</Link>}
    {payload && <section className="space-y-3 rounded border border-amber-200 bg-amber-50 p-4" aria-label="同じお客様の未分類LINE受信">
      <h3 className="font-semibold text-amber-950">同じお客様の未分類LINE受信</h3>
      <p className="text-sm text-amber-900">案件未確定・どの修理案件への連絡か未確認です。この欄は閲覧専用です。</p>
      {payload.unclassifiedMessages.length > 0 && <p className="text-xs text-amber-800">新しい受信から順に表示しています。</p>}
      {payload.hasEarlierUnclassifiedMessages && <p className="text-xs text-amber-800">直近50件を新しい順に表示しています。</p>}
      {payload.unclassifiedMessages.length === 0 && <p className="text-sm text-amber-800">未分類のLINE受信はありません。</p>}
      {payload.unclassifiedMessages.length > 0 && <div className="max-h-[28rem] space-y-3 overflow-y-auto">
        {payload.unclassifiedMessages.map((message) => <article key={message.id} className="rounded border bg-white p-3 text-sm">
          <span className="rounded bg-amber-100 px-1 text-xs text-amber-950">案件未確定</span>
          {message.body && <p className="mt-2 whitespace-pre-wrap break-words">{message.body}</p>}
          {message.messageType === "IMAGE" && <div className="mt-2 space-y-2">{message.files.filter((file) => file.uploadStatus === "STORED").map((file) => <img key={file.id} src={`/api/inquiries/${message.inquiryId}/line/files/${file.id}`} alt="LINE受信画像" className="max-h-80 max-w-full rounded object-contain" loading="lazy" />)}</div>}
          {message.messageType === "FILE" && <p className="mt-2 text-zinc-500">ファイルメッセージ</p>}
          {message.messageType === "OTHER" && <p className="mt-2 text-zinc-500">その他のLINEメッセージ</p>}
          <p className="mt-2 text-right text-xs text-zinc-500">受信 · {displayTime(message.receivedAt ?? message.createdAt)}</p>
        </article>)}
      </div>}
    </section>}
    {payload && <RepairAiBriefPanel key={payload.aiBrief?.id ?? "none"} repairId={repairId} originSummary={payload.originAiSummary} aiBrief={payload.aiBrief} canReply={payload.sendAvailable} onApplyReplyDraft={(text) => { setReplyText(text); intentRef.current = null; }} />}
    {payload?.available && <>
      <div className="flex flex-wrap items-center gap-3">
        {payload.sourceInquiryId && <Link className="text-xs text-blue-700 underline" href={`/inquiries/${payload.sourceInquiryId}/review`}>元のInquiryを開く</Link>}
      </div>
      {payload.hasEarlierMessages && <p className="text-xs text-zinc-500">この修理に関連付けられた新しい200件を表示しています。</p>}
      <div className="max-h-[36rem] space-y-3 overflow-y-auto rounded border bg-zinc-50 p-3">
        {timeline.length === 0 && <p className="py-6 text-center text-sm text-zinc-500">表示するLINEはありません。</p>}
        {timeline.map((item, index) => {
          const after = payload.promotedAt !== null && new Date(item.at).getTime() >= new Date(payload.promotedAt).getTime();
          const previous = index > 0 && payload.promotedAt !== null && new Date(timeline[index - 1].at).getTime() >= new Date(payload.promotedAt).getTime();
          const links = item.kind === "message" ? item.message.relatedRepairIds : item.outbox.relatedRepairIds;
          const classification = item.kind === "message" ? item.message.classification : null;
          const outgoing = item.kind === "outbox" || item.message.direction === "OUTBOUND";
          return <div key={item.key}>
            {payload.promotedAt !== null && (index === 0 || (after && !previous)) && <div className="border-b py-2 text-center text-xs font-semibold text-zinc-600">{after ? "受付後" : "受付前"}</div>}
            <div className={`flex ${outgoing ? "justify-end" : "justify-start"}`}><div className={`max-w-[85%] rounded-lg border p-3 text-sm ${item.kind === "outbox" ? "border-blue-200 bg-blue-50" : outgoing ? "border-emerald-200 bg-emerald-50" : "bg-white"}`}>
              <div className="mb-1 flex flex-wrap gap-1 text-xs">
                {classification?.scope === "COMMON" && <span className="rounded bg-indigo-100 px-1">共通</span>}
                {item.kind === "message" && !item.message.editable && <span className="rounded bg-indigo-100 px-1">受付後の関連</span>}
                {links.map((id) => <span key={id} className="rounded bg-blue-100 px-1">{repairLabel(id)}</span>)}
                {classification?.source && <span className="rounded bg-zinc-200 px-1">{classification.source === "MANUAL" ? "手動確定" : "AI"}</span>}
              </div>
              <p className="whitespace-pre-wrap break-words">{item.kind === "outbox" ? item.outbox.text : item.message.body}</p>
              {item.kind === "message" && item.message.direction === "INBOUND" && item.message.messageType === "IMAGE" && <div className="space-y-2">{item.message.files.filter((file) => file.uploadStatus === "STORED").map((file) => <img key={file.id} src={`/api/inquiries/${item.message.inquiryId}/line/files/${file.id}`} alt="LINE受信画像" className="max-h-80 max-w-full rounded object-contain" loading="lazy" />)}</div>}
              {item.kind === "message" && item.message.messageType === "FILE" && <p className="text-zinc-500">ファイルメッセージ</p>}
              {item.kind === "message" && item.message.messageType === "OTHER" && <p className="text-zinc-500">その他のLINEメッセージ</p>}
              <div className="mt-2 text-right text-xs text-zinc-500">{item.kind === "outbox" ? statusLabels[item.outbox.status] : outgoing ? "送信済み" : "受信"} · {displayTime(item.at)}</div>
              {item.kind === "message" && item.message.editable && <ClassificationEditor key={item.message.id} inquiryId={item.message.inquiryId} message={item.message} watchOptions={payload.watchOptions} onSaved={refresh} onSaving={pauseRefresh} onFinished={() => { mutationCountRef.current--; }} />}
            </div></div>
          </div>;
        })}
      </div>
      {!payload.sendAvailable && <p className="rounded border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">元のInquiryまたは確認済みのLINE送信先がないため、この画面からの返信はできません。</p>}
      <div className="space-y-2 border-t pt-4"><label htmlFor="repair-line-reply" className="text-sm font-medium">お客様へのLINE返信</label>
        <Textarea id="repair-line-reply" value={replyText} onChange={(event) => { setReplyText(event.target.value); if (intentRef.current?.text !== event.target.value) intentRef.current = null; }} maxLength={5000} disabled={!payload.sendAvailable || sending} placeholder="お客様へ送る内容を入力" className="min-h-28" />
        <div className="flex flex-wrap justify-between gap-2 text-xs"><p className="text-amber-700">ここに入力した内容はお客様へのLINE送信用です。内部メモではありません。</p><span>{replyText.length} / 5000</span></div>
        <div className="flex justify-end"><Button type="button" onClick={() => void send()} disabled={!payload.sendAvailable || sending || !replyText.trim() || replyText.length > 5000}>{sending ? "追加中…" : "LINE送信待ちに追加"}</Button></div>
      </div>
    </>}

  </section>;
}

function ClassificationEditor({ inquiryId, message, watchOptions, onSaved, onSaving, onFinished }: { inquiryId: number; message: Message; watchOptions: Payload["watchOptions"]; onSaved: () => Promise<void>; onSaving: () => void; onFinished: () => void }) {
  const [scope, setScope] = useState<"WATCHES" | "COMMON" | "UNASSIGNED">(message.classification?.scope ?? "UNASSIGNED");
  const [watchIds, setWatchIds] = useState<number[]>(message.classification?.watchIds ?? []);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirtyRef = useRef(false);
  const classificationKey = JSON.stringify(message.classification);
  useEffect(() => {
    if (dirtyRef.current) return;
    setScope(message.classification?.scope ?? "UNASSIGNED");
    setWatchIds(message.classification?.watchIds ?? []);
  }, [classificationKey]);
  async function save() {
    if (scope === "WATCHES" && watchIds.length === 0) { setError("時計を1件以上選択してください。"); return; }
    setSaving(true); setError(null); onSaving();
    try {
      const response = await fetch(`/api/inquiries/${inquiryId}/line`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ messageId: message.id, scope, watchIds }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "関連付けを保存できませんでした。");
      dirtyRef.current = false;
      await onSaved();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "関連付けを保存できませんでした。"); }
    finally { onFinished(); setSaving(false); }
  }
  return <details className="mt-2 border-t pt-2"><summary className="cursor-pointer text-xs text-blue-700">関連を変更</summary><div className="mt-2 space-y-2 text-xs">
    <div className="flex gap-2"><Button type="button" size="sm" variant={scope === "UNASSIGNED" ? "default" : "outline"} onClick={() => { dirtyRef.current = true; setScope("UNASSIGNED"); setWatchIds([]); }}>未特定</Button><Button type="button" size="sm" variant={scope === "COMMON" ? "default" : "outline"} onClick={() => { dirtyRef.current = true; setScope("COMMON"); setWatchIds([]); }}>共通</Button></div>
    <p>時計に関連</p><div className="grid gap-1 sm:grid-cols-2">{watchOptions.map((watch) => <label key={watch.id} className="flex gap-2 rounded border p-2"><input type="checkbox" checked={watchIds.includes(watch.id)} onChange={() => { dirtyRef.current = true; setScope("WATCHES"); setWatchIds((current) => current.includes(watch.id) ? current.filter((id) => id !== watch.id) : [...current, watch.id]); }} />時計{watch.position}{watch.label ? `・${watch.label}` : ""}</label>)}</div>
    {error && <p className="text-red-700">{error}</p>}<Button type="button" size="sm" disabled={saving || (scope === "WATCHES" && watchIds.length === 0)} onClick={() => void save()}>{saving ? "保存中…" : "この関連を確定"}</Button>
  </div></details>;
}
