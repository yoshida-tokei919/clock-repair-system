"use client";

import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  canSelectCasePhoto, caseFieldLabels, formatPublicCaseRef, makeCaseDrafts,
  selectCasePhoto, setCasePrimaryPhoto, updateCaseDraft,
  type CaseChannel, type CaseField, type CasePhoto, type EditableText, type InlineCaseData, type InlineCaseDraft,
} from "@/lib/public-case-inline-editor";
import { repairPhotoCategoryLabels, repairPhotoStageLabels } from "@/lib/repair-photo-sharing";

const fields = Object.keys(caseFieldLabels) as CaseField[];
const channelLabels = { b2b: "B2B向け", b2c: "一般向け" };

export function PublicCaseInlineEditor({ repairId }: { repairId: number }) {
  const [data, setData] = useState<InlineCaseData>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`/api/repairs/${repairId}/public-case/editor`, { cache: "no-store" });
      if (!response.ok) {
        const result = await response.json().catch(() => null);
        throw new Error(result?.error ?? "編集データを取得できませんでした。");
      }
      setData(await response.json());
    } catch (error) {
      setError(error instanceof Error ? error.message : "編集データを取得できませんでした。");
    } finally {
      setLoading(false);
    }
  }

  return <details className="mt-3 border-t pt-3" onToggle={(event) => {
    if (event.currentTarget.open && !data && !loading && !error) void load();
  }}>
    <summary className="w-fit cursor-pointer font-semibold text-blue-700">公開内容を編集・確認</summary>
    {loading && <p role="status" className="mt-3">編集データを読み込んでいます…</p>}
    {error && <div className="mt-3 space-y-2">
      <p role="alert">{error}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => void load()}>再読み込み</Button>
    </div>}
    {data && <DraftEditor data={data} />}
  </details>;
}

function DraftEditor({ data }: { data: InlineCaseData }) {
  const [channel, setChannel] = useState<CaseChannel>("b2b");
  const [drafts, setDrafts] = useState(() => makeCaseDrafts(data));
  const radioName = useId();
  const draft = drafts[channel];
  const unresolvedSnapshotCount = data.channels.b2c.photos?.unresolvedSnapshotCount ?? 0;
  const update = (change: (draft: InlineCaseDraft) => InlineCaseDraft) =>
    setDrafts((current) => updateCaseDraft(current, channel, change));

  return <div className="mt-3 space-y-5 rounded-md bg-slate-50 p-4">
    <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-amber-950">
      <strong>未保存</strong>。入力内容はこの画面内だけで確認できます。ページを移動・再読み込みすると失われます。
    </p>
    {unresolvedSnapshotCount > 0 && <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-amber-950">
      一般向けの保存済み画像のうち {unresolvedSnapshotCount} 枚は、選択可能な元の修理写真と紐づけられませんでした。公開前に確認が必要です。
    </p>}
    <fieldset>
      <legend className="font-semibold">編集対象</legend>
      <div className="mt-2 flex flex-wrap gap-3">
        {(["b2b", "b2c"] as const).map((target) => <label key={target} className="rounded border bg-white px-3 py-2">
          <input type="radio" name={`${radioName}-channel`} checked={target === channel} onChange={() => setChannel(target)} /> {channelLabels[target]}
        </label>)}
      </div>
    </fieldset>
    <fieldset>
      <legend className="font-semibold">時計情報</legend>
      <div className="mt-2 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {fields.map((field) => <TextChoice key={field} label={caseFieldLabels[field]} value={draft.fields[field]} onChange={(value) => {
          update((current) => ({ ...current, fields: { ...current.fields, [field]: { ...current.fields[field], ...value } } }));
        }} />)}
      </div>
    </fieldset>
    <div className="grid gap-4 sm:grid-cols-2">
      {(["workNames", "partNames"] as const).map((group) => {
        const label = group === "workNames" ? "作業名" : "部品名";
        return <fieldset key={group}>
          <legend className="font-semibold">{label}</legend>
          <div className="mt-2 space-y-2">
            {draft[group].map((item, index) => <TextChoice key={index} label={`${label} ${index + 1}`} value={item} onChange={(value) => {
              update((current) => ({ ...current, [group]: current[group].map((row, i) => i === index ? { ...row, ...value } : row) }));
            }} />)}
            {!draft[group].length && <p className="text-slate-600">候補なし</p>}
          </div>
        </fieldset>;
      })}
    </div>
    <label className="block font-semibold">
      公開本文
      <Textarea className="mt-2 bg-white font-normal" value={draft.body} onChange={(event) => {
        const body = event.target.value;
        update((current) => ({ ...current, body }));
      }} />
    </label>
    <fieldset>
      <legend className="font-semibold">写真（{draft.photos.photoIds.length} 枚選択）</legend>
      {data.photos.length > 0 ? <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5">
        {data.photos.map((photo) => {
          const label = [photo.stage && repairPhotoStageLabels[photo.stage], repairPhotoCategoryLabels[photo.category]].filter(Boolean).join(" / ");
          const selected = draft.photos.photoIds.includes(photo.id);
          return <div key={photo.id} className="min-w-0 space-y-2 rounded border bg-white p-2">
            <PhotoPreview photo={photo} label={label} />
            <p>{label}</p>
            {!photo.publicCaseVisible && <p className="text-xs text-slate-600">掲載許可なし</p>}
            <label className="block">
              <input type="checkbox" aria-label={`${label}を使用`} checked={selected} disabled={!canSelectCasePhoto(photo)}
                onChange={(event) => {
                  const checked = event.target.checked;
                  update((current) => ({ ...current, photos: selectCasePhoto(current.photos, photo, checked) }));
                }} /> 使用する
            </label>
            {selected && <label className="block">
              <input type="radio" name={`${radioName}-primary`} aria-label={`${label}をメイン写真にする`}
                checked={draft.photos.primaryPhotoId === photo.id}
                onChange={() => update((current) => ({ ...current, photos: setCasePrimaryPhoto(current.photos, photo.id) }))} /> メイン写真
            </label>}
          </div>;
        })}
      </div> : <p className="mt-2 text-slate-600">修理写真はありません。</p>}
    </fieldset>
    <CasePreview draft={draft} channel={channel} />
  </div>;
}

function TextChoice({ label, value, onChange }: {
  label: string;
  value: EditableText;
  onChange: (value: Partial<EditableText>) => void;
}) {
  const inputId = useId();
  return <div className="space-y-1">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label htmlFor={inputId}>{label}</label>
      <label className="text-slate-600">
        <input type="checkbox" aria-label={`${label}を表示`} checked={value.included}
          onChange={(event) => onChange({ included: event.target.checked })} /> 表示
      </label>
    </div>
    <Input id={inputId} value={value.value} className="bg-white"
      onChange={(event) => onChange({ value: event.target.value })} />
  </div>;
}

function PhotoPreview({ photo, label }: { photo: CasePhoto; label: string }) {
  const [failed, setFailed] = useState(false);
  if (!photo.previewable || failed) {
    return <div className="grid aspect-square place-items-center rounded bg-slate-100 text-center text-slate-600">プレビュー不可</div>;
  }
  const src = `/api/repair-photos/${photo.id}`;
  return <Dialog>
    <DialogTrigger asChild>
      <button type="button" aria-label={`${label}の写真を拡大`} className="block w-full overflow-hidden rounded bg-slate-100">
        {/* eslint-disable-next-line @next/next/no-img-element -- Use the authenticated endpoint directly. */}
        <img src={src} alt={label} loading="lazy" decoding="async" onError={() => setFailed(true)} className="aspect-square w-full object-cover" />
      </button>
    </DialogTrigger>
    <DialogContent className="max-w-[min(94vw,64rem)]" aria-describedby={undefined}>
      <DialogTitle>{label}</DialogTitle>
      {/* eslint-disable-next-line @next/next/no-img-element -- Use the authenticated endpoint directly. */}
      <img src={src} alt={label} className="max-h-[75vh] w-full object-contain" />
    </DialogContent>
  </Dialog>;
}

function CasePreview({ draft, channel }: { draft: InlineCaseDraft; channel: CaseChannel }) {
  const visibleText = ({ value, included }: EditableText) => included ? value.trim() : "";
  const ref = formatPublicCaseRef(visibleText(draft.fields.modelRef), visibleText(draft.fields.caseRef));
  const details = [
    ["ブランド", visibleText(draft.fields.brand)],
    ["モデル", visibleText(draft.fields.model)],
    ["Ref", ref],
    ["Cal", visibleText(draft.fields.caliber)],
    ["作業", draft.workNames.map(visibleText).filter(Boolean).join("、")],
    ["部品", draft.partNames.map(visibleText).filter(Boolean).join("、")],
  ].filter(([, value]) => value);

  return <section className="space-y-2 rounded border bg-white p-3">
    <h3 className="font-semibold">{channelLabels[channel]}のテキストプレビュー</h3>
    <dl className="space-y-1">
      {details.map(([label, value]) => <div key={label} className="flex gap-3">
        <dt className="w-20 shrink-0 text-slate-600">{label}</dt>
        <dd className="min-w-0 break-words">{value}</dd>
      </div>)}
    </dl>
    {draft.body.trim() && <p className="whitespace-pre-wrap break-words">{draft.body}</p>}
  </section>;
}
