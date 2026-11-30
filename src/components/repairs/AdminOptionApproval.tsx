"use client";

import { useEffect, useState } from "react";
import { selectedOptionTotal } from "@/lib/estimate-option-totals";

type Line = { quantity: number; unitPrice: number };
type Choice = { id: number; kind: string; name: string; lines: Line[] };
type Options = { available: boolean; choices: Choice[]; commonLines: Line[]; mode: "INCLUSIVE" | "EXCLUSIVE";
  pdfFileId: number | null; optionSourceHash: string | null; customerType: string; unavailableMessage?: string | null };

export function AdminOptionApproval({ repairId }: { repairId: number }) {
  const [loaded, setLoaded] = useState<{ repairId: number; options: Options } | null>(null);
  const [planId, setPlanId] = useState<number | null>(null);
  const [addOnIds, setAddOnIds] = useState<number[]>([]);
  const [source, setSource] = useState<"line" | "other" | "">("");
  const [approvalAt, setApprovalAt] = useState("");
  const [approverName, setApproverName] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setLoaded(null); setPlanId(null); setAddOnIds([]); setSource(""); setApprovalAt("");
    setApproverName(""); setConfirmed(false); setError("");
    fetch(`/api/repairs/${repairId}/option-approval`, { cache: "no-store" }).then(async response => {
      if (!response.ok) throw new Error("選択肢を読み込めませんでした。");
      const data = await response.json();
      if (live) setLoaded({ repairId, options: data });
    }).catch(cause => { if (live) setError(cause.message); });
    return () => { live = false; };
  }, [repairId]);
  if (!loaded || loaded.repairId !== repairId) return error ? <p role="alert" className="text-sm text-red-700">{error}</p> : null;
  const options = loaded.options;
  if (!options.available) return options.unavailableMessage ? <p role="alert" className="my-3 text-sm text-amber-800">{options.unavailableMessage}</p> : null;
  const plans = options.choices.filter(choice => choice.kind === "PLAN");
  const addOns = options.choices.filter(choice => choice.kind === "ADD_ON");
  const plan = plans.find(choice => choice.id === planId) ?? null;
  const selectedAddOns = addOns.filter(choice => addOnIds.includes(choice.id));
  const gross = selectedOptionTotal(options.commonLines, plan, selectedAddOns, options.mode).grossAmount;
  const ready = (!plans.length || !!plan) && !!source && !!approvalAt && (options.customerType !== "business" || !!approverName.trim()) && confirmed && !!options.pdfFileId && !!options.optionSourceHash;
  const submit = async () => {
    if (!ready || submitting) return;
    setSubmitting(true); setError("");
    try {
      const response = await fetch(`/api/repairs/${repairId}/option-approval`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ planChoiceId: planId, addOnChoiceIds: addOnIds, approverName: approverName.trim(), decisionSource: source, approvalAt,
          operatorConfirmed: confirmed, expectedGrossAmount: gross, pdfFileId: options.pdfFileId, optionSourceHash: options.optionSourceHash }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "承認を記録できませんでした。");
      window.location.reload();
    } catch (cause) { setError(cause instanceof Error ? cause.message : "承認を記録できませんでした。ページを再読込して確認してください。"); }
    finally { setSubmitting(false); }
  };
  return <section className="my-3 rounded border border-blue-200 bg-blue-50 p-3 text-sm" aria-label="見積選択肢の代理承認">
    <h3 className="font-bold">見積選択肢の代理承認</h3>
    <p>顧客から実際に得た選択だけを記録してください。</p>
    {plans.length > 0 && <fieldset className="mt-2"><legend>プラン（1つ選択）</legend>{plans.map(choice =>
      <label key={choice.id} className="mr-4 inline-flex gap-1"><input type="radio" name={`proxy-plan-${repairId}`} checked={planId === choice.id}
        onChange={() => { setPlanId(choice.id); setConfirmed(false); }} />{choice.name}</label>)}</fieldset>}
    {addOns.length > 0 && <fieldset className="mt-2"><legend>追加作業</legend>{addOns.map(choice =>
      <label key={choice.id} className="mr-4 inline-flex gap-1"><input type="checkbox" checked={addOnIds.includes(choice.id)}
        onChange={event => { setAddOnIds(current => event.target.checked ? [...current, choice.id] : current.filter(id => id !== choice.id)); setConfirmed(false); }} />{choice.name}</label>)}</fieldset>}
    <p className="mt-2 font-bold">選択した税込合計: ¥{gross.toLocaleString("ja-JP")}</p>
    {options.customerType === "business" && <label className="mt-2 block">回答した担当者名 <input value={approverName} maxLength={100} onChange={event => { setApproverName(event.target.value); setConfirmed(false); }} className="rounded border p-1" /></label>}
    <label className="mt-2 block">顧客の回答元 <select value={source} onChange={event => { setSource(event.target.value as "line" | "other"); setConfirmed(false); }} className="ml-2 rounded border p-1">
      <option value="">選択してください</option><option value="line">LINE</option><option value="other">その他</option></select></label>
    <label className="mt-2 block">実際に顧客の回答を得た日時（日本時間） <input type="datetime-local" value={approvalAt} onChange={event => { setApprovalAt(event.target.value); setConfirmed(false); }} className="rounded border p-1" /></label>
    <label className="mt-2 flex items-center gap-2"><input type="checkbox" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />顧客の選択、回答元、日時、税込合計を確認しました</label>
    <button type="button" disabled={!ready || submitting} onClick={submit} className="mt-2 rounded bg-blue-700 px-3 py-2 font-bold text-white disabled:opacity-50">{submitting ? "記録中…" : "代理承認を記録"}</button>
    {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}
  </section>;
}
