"use client";

import { useId, useState } from "react";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { fieldLimits, includedCaseContent, lineSourceKey, maxMaskedDraftPhotos, photoKey, updateCasePhotoSelection, type ChannelContent, type EditedLine, type LineSource, type SelectedPhoto } from "@/lib/public-case-channels";
import { caseFieldLabels, formatPublicCaseRef, type CaseChannel } from "@/lib/public-case-inline-editor";
import type { CaseManagementData } from "@/lib/public-case-management";
import { repairPhotoCategoryLabels, repairPhotoStageLabels } from "@/lib/repair-photo-sharing";
import type { PhotoMask } from "@/lib/public-case-photo-masks";
import { PhotoMaskEditor, PhotoMaskPreview } from "./PhotoMaskEditor";

const labels = { ...caseFieldLabels, title: "見出し", body: "説明文" };
const channelLabels = { b2c: "一般向け（B2C）", b2b: "業者向け（B2B）" };
const statusLabels = { PUBLISHED: "公開中", HIDDEN: "非公開", READY: "公開準備中", ARCHIVED: "アーカイブ済み" };
const button = "rounded border px-3 py-1.5 font-medium disabled:opacity-50";
const input = "w-full rounded border px-2 py-1.5";

function LineEditor({ kind, lines, work, sources, channel, onChange }: {
  kind: LineSource["kind"]; lines: EditedLine[]; work: EditedLine[]; sources: LineSource[];
  channel: CaseChannel; onChange: (next: EditedLine[]) => void;
}) {
  const label = kind === "work" ? "作業" : "部品";
  const byKey = new Map(sources.map((source) => [source.key, source]));
  const used = new Set(lines.map((line) => lineSourceKey(line.source, byKey)));
  const choices = sources.filter((source) => source.kind === kind && !source.currentKey && !used.has(source.key));
  return <fieldset className="space-y-2 rounded border p-3">
    <legend className="font-semibold">{label}</legend>
    {lines.map((line, index) => {
      const source = line.source ? byKey.get(line.source) : undefined;
      const price = source?.amount;
      const relatedWork = lineSourceKey(source?.relatedWork ?? null, byKey);
      const priceAllowed = Boolean(price && (kind === "work" || (relatedWork && work.some((item) =>
        item.included !== false && lineSourceKey(item.source, byKey) === relatedWork))));
      const change = (update: Partial<EditedLine>) => onChange(lines.map((current, i) => i === index ? { ...current, ...update } : current));
      return <div key={line.source ?? `manual:${index}`} className="flex flex-wrap items-center gap-2">
        <label className="shrink-0">
          <input type="checkbox" aria-label={`${label} ${index + 1} を掲載`} checked={line.included !== false}
            onChange={(event) => change({ included: event.target.checked })} /> 掲載
        </label>
        <input aria-label={`${label}名 ${index + 1}`} className={`${input} min-w-40 flex-1`} maxLength={200} value={line.name}
          onChange={(event) => change({ name: event.target.value })} />
        {channel === "b2b" && (priceAllowed || line.showPrice) && <label>
          <input type="checkbox" checked={line.showPrice} disabled={line.included === false || (!priceAllowed && !line.showPrice)}
            onChange={(event) => change({ showPrice: event.target.checked })} />
          {" "}{priceAllowed ? `参考価格 ¥${price?.toLocaleString("ja-JP")} を表示` : "対応する作業または公開可能な価格を確認"}
        </label>}
        {line.source && !source && <span className="text-amber-800">元明細が見つかりません</span>}
        {line.included === false && <button type="button" className={button} aria-label={`${label} ${index + 1} を下書きから削除`}
          onClick={() => onChange(lines.filter((_, i) => i !== index))}>削除</button>}
      </div>;
    })}
    <div className="flex flex-wrap gap-2">
      <select aria-label={`元の${label}を追加`} className="max-w-full rounded border p-1.5" value="" disabled={!choices.length || lines.length >= 100}
        onChange={(event) => {
          const source = choices.find(({ key }) => key === event.target.value);
          if (source) onChange([...lines, { source: source.key, name: source.names[channel], showPrice: false }]);
        }}>
        <option value="">元の{label}を追加</option>
        {choices.map((choice) => <option key={choice.key} value={choice.key}>{choice.names[channel]}</option>)}
      </select>
      <button type="button" className={button} disabled={lines.length >= 100}
        onClick={() => onChange([...lines, { source: null, name: "", showPrice: false }])}>名称を追加</button>
    </div>
  </fieldset>;
}

function photoUrl(photo: Pick<SelectedPhoto, "kind" | "id">) {
  return photo.kind === "saved" ? `/api/public-case-images/${photo.id}` : `/api/repair-photos/${photo.id}`;
}

function PhotoThumbnail({ photo, label, masks = [], onMasksChange, selectionView }: {
  photo: Pick<SelectedPhoto, "kind" | "id">;
  label: string;
  masks?: PhotoMask[];
  onMasksChange?: (masks: PhotoMask[]) => void;
  selectionView?: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [before, setBefore] = useState(false);
  const src = photoUrl(photo);
  return <Dialog onOpenChange={(opened) => {
    if (!opened) {
      setEditing(false);
      setBefore(false);
    }
  }}>
    <DialogTrigger asChild>
      <button type="button" aria-label={`${label}を拡大`} className="block w-full cursor-zoom-in rounded bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-700">
        <PhotoMaskPreview src={src} label={label} masks={masks} thumbnail />
      </button>
    </DialogTrigger>
    <DialogContent className="max-h-[95vh] max-w-[min(94vw,64rem)] overflow-y-auto" aria-describedby={undefined}>
      <DialogTitle>{label}</DialogTitle>
      {editing && onMasksChange
        ? <PhotoMaskEditor src={src} label={label} initial={masks} onCancel={() => setEditing(false)}
          onApply={(next) => { onMasksChange(next); setEditing(false); }} />
        : <>
          <PhotoMaskPreview src={src} label={label} masks={masks} before={before} />
          {masks.length > 0 && <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>{before ? "元の写真" : "マスク適用後の下書きプレビュー"}</span>
            <button type="button" className={button} aria-pressed={before} onClick={() => setBefore(!before)}>
              {before ? "マスク後を表示" : "元の写真を表示"}
            </button>
          </div>}
          {onMasksChange && <button type="button" className="justify-self-start rounded px-2 py-1 text-sm text-slate-600 hover:bg-slate-100"
            aria-label="マスクを編集" title="マスクを編集" onClick={() => { setBefore(false); setEditing(true); }}>{"\u5199\u771f\u52a0\u5de5"}</button>}
          {selectionView && photo.kind === "saved" && <p className="text-sm text-slate-700">マスクを設定するには、元の修理写真を選択してください。</p>}
          {selectionView && photo.kind === "repair" && !onMasksChange && <p className="text-sm text-slate-700">
            この公開先で写真を選択し、必要な掲載許可を確認するとマスクを編集できます。
          </p>}
        </>}
    </DialogContent>
  </Dialog>;
}

function PhotoEditor({ data, content, onChange }: {
  data: CaseManagementData; content: ChannelContent; onChange: (next: ChannelContent) => void;
}) {
  const mainPhotoGroup = useId();
  const stash = new Map(content.stashedPhotoMasks?.map(({ id, masks }) => [id, masks]));
  const maskLimitReached = stash.size + content.photos.filter((photo) => photo.masks?.length).length >= maxMaskedDraftPhotos;
  const options = [
    ...data.photos.map((photo, index) => ({
      kind: "repair" as const, id: photo.id,
      label: [`修理写真 ${index + 1}`, photo.stage && repairPhotoStageLabels[photo.stage], repairPhotoCategoryLabels[photo.category]].filter(Boolean).join(" · "),
      previewable: photo.previewable, needsConfirmation: !photo.publicCaseVisible,
    })),
    ...data.savedPhotos.map((photo, index) => ({ ...photo, kind: "saved" as const, label: `既存の掲載写真 ${index + 1}` })),
  ];
  for (const photo of content.photos) {
    if (!options.some((option) => photoKey(option) === photoKey(photo))) {
      options.push({ ...photo, label: "元の写真が見つかりません", previewable: false, needsConfirmation: false });
    }
  }
  return <fieldset className="space-y-2 rounded border p-3">
    <legend className="font-semibold">掲載写真</legend>
    {data.optedOut && <p className="text-amber-800">お客様は写真掲載を希望していません。</p>}
    {maskLimitReached && <p className="text-amber-800">下書きに保持できるマスク付き写真は {maxMaskedDraftPhotos} 枚までです。</p>}
    {!options.length && <p>写真がありません。</p>}
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {options.map((option) => {
        const key = photoKey(option);
        const selected = content.photos.find((photo) => photoKey(photo) === key);
        const masks = selected?.masks ?? (option.kind === "repair" ? stash.get(option.id) : undefined);
        const select = (checked: boolean) => {
          if (checked && option.needsConfirmation && !window.confirm(`${option.label} は通常の公開対象外です。この写真の掲載許可を確認しましたか？`)) return;
          onChange(updateCasePhotoSelection(content, option, checked, checked && option.needsConfirmation));
        };
        return <div key={key} className="space-y-1 rounded border p-2">
          {option.previewable
            ? <PhotoThumbnail photo={option} label={option.label} masks={masks} selectionView
              onMasksChange={selected && option.kind === "repair" && !data.optedOut && (!option.needsConfirmation || selected.confirmed)
                && (!maskLimitReached || selected.masks?.length)
                ? (masks) => onChange({ ...content, photos: content.photos.map((photo) => {
                  if (photoKey(photo) !== key) return photo;
                  return { kind: photo.kind, id: photo.id, confirmed: photo.confirmed, ...(masks.length ? { masks } : {}) };
                }) })
                : undefined} />
            : <p className="text-amber-800">プレビューできません</p>}
          <p>{option.label}</p>
          {masks?.length ? <p className="text-sm text-slate-700">下書きマスク {masks.length} 件{!selected && "（選択解除中）"}</p> : null}
          <label className="block">
            <input type="checkbox" checked={Boolean(selected)}
              disabled={!selected && (data.optedOut || !option.previewable || content.photos.length >= 30)}
              onChange={(event) => select(event.target.checked)} />
            {" "}{option.needsConfirmation ? "掲載許可を個別確認して選択" : "この公開先に掲載"}
          </label>
          {selected && option.needsConfirmation && !selected.confirmed &&
            <button type="button" disabled={data.optedOut} className={button} onClick={() => select(true)}>掲載許可を確認</button>}
          {selected && <label className="block">
            <input type="radio" name={mainPhotoGroup} checked={content.mainPhoto === key}
              onChange={() => onChange({ ...content, mainPhoto: key })} /> メイン写真
          </label>}
        </div>;
      })}
    </div>
  </fieldset>;
}

function CasePreview({ content, channel, data }: { content: ChannelContent; channel: CaseChannel; data: CaseManagementData }) {
  const included = includedCaseContent(content);
  const { fields } = included;
  const ref = formatPublicCaseRef(fields.modelRef, fields.caseRef);
  const sources = new Map(data.sources.map((source) => [source.key, source]));
  const work = new Set(included.work.map((line) => lineSourceKey(line.source, sources)));
  const photos = [...content.photos].sort((first, second) =>
    Number(photoKey(second) === content.mainPhoto) - Number(photoKey(first) === content.mainPhoto));
  return <section aria-label="公開プレビュー" className="space-y-3 rounded border bg-white p-4">
    <p className="text-sm text-slate-700">公開プレビュー · 編集中の下書き</p>
    {[fields.brand, fields.model, ref, fields.caliber].some(Boolean) &&
      <p>{[fields.brand, fields.model, ref && `Ref. ${ref}`, fields.caliber && `Cal. ${fields.caliber}`].filter(Boolean).join(" · ")}</p>}
    {fields.title && <h3 className="text-lg font-semibold">{fields.title}</h3>}
    {fields.body && <p className="whitespace-pre-wrap">{fields.body}</p>}
    {(["work", "parts"] as const).map((kind) => included[kind].length > 0 && <ul key={kind} className="list-disc pl-5">
      {included[kind].map((line, index) => {
        const source = line.source ? sources.get(line.source) : undefined;
        const relatedWork = lineSourceKey(source?.relatedWork ?? null, sources);
        const amount = channel === "b2b" && line.showPrice && (kind === "work" || (relatedWork && work.has(relatedWork))) ? source?.amount : null;
        return <li key={line.source ?? index}>{line.name}{amount ? ` ¥${amount.toLocaleString("ja-JP")}` : ""}</li>;
      })}
    </ul>)}
    {photos.length > 0 && <div className="grid gap-2 sm:grid-cols-3 xl:grid-cols-4">{photos.map((photo, index) => {
      const options = photo.kind === "saved" ? data.savedPhotos : data.photos;
      return options.some((option) => option.id === photo.id && option.previewable)
        ? <PhotoThumbnail key={photoKey(photo)} photo={photo} label={`掲載写真 ${index + 1}`} masks={photo.masks} />
        : <p key={photoKey(photo)} className="text-amber-800">プレビューできません</p>;
    })}</div>}
  </section>;
}

export function PublicCaseInlineEditor({ repairId, initialStatuses }: {
  repairId: number; initialStatuses?: Record<CaseChannel, keyof typeof statusLabels>;
}) {
  const [data, setData] = useState<CaseManagementData>();
  const [open, setOpen] = useState(false);
  const [channel, setChannel] = useState<CaseChannel>("b2c");
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState(false);
  const [message, setMessage] = useState("");
  const [conflict, setConflict] = useState(false);
  const endpoint = `/api/repairs/${repairId}/public-case/editor`;
  const state = data?.channels[channel];

  async function load() {
    setOpen(true);
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setData(result);
      setConflict(false);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "取得できませんでした。");
    } finally { setBusy(false); }
  }

  function change(content: ChannelContent) {
    setData((current) => current && { ...current, channels: {
      ...current.channels, [channel]: { ...current.channels[channel], content },
    } });
  }

  async function submit(action: "save" | "publish" | "unpublish") {
    if (!state || busy) return;
    const { content, revision } = state;
    const confirmNoPhotos = action === "publish" && !content.photos.length;
    if (action === "publish") {
      const detail = confirmNoPhotos ? "写真なしで公開します。" : "選択した写真を公開します。";
      const masked = content.photos.some((photo) => photo.masks?.length);
      const privacy = masked ? "\n以前に取得・保存された写真は回収できません。" : "";
      if (!window.confirm(`${channelLabels[channel]}に${detail}\n個人情報や内部情報が含まれていないことを確認しましたか？${privacy}`)) return;
    }
    if (action === "unpublish" && !window.confirm(`${channelLabels[channel]}の公開を停止しますか？`)) return;
    setBusy(true);
    setMessage("");
    try {
      const send = (reviewedOtherPhotos?: true) => fetch(endpoint, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel, action, revision, ...(action === "unpublish" ? {} : { content }),
          ...(action === "publish" ? { confirmNoPhotos, confirmPublicContent: true, reviewedOtherPhotos } : {}),
        }),
      });
      let response = await send();
      let result = await response.json();
      if (action === "publish" && response.status === 422) {
        setMessage(result.error);
        if (!window.confirm(`${result.error}\n別の公開先の写真を確認済みで、今回の公開先だけを更新しますか？`)) return;
        response = await send(true);
        result = await response.json();
      }
      if (!response.ok) {
        setConflict(response.status === 409);
        throw new Error(result.error);
      }
      setData((current) => current && { ...current, caseId: result.caseId, channels: {
        ...current.channels, [channel]: { content, revision: result.revision, status: result.status, publishedAt: result.publishedAt },
      } });
      setMessage(action === "save" ? "下書きを保存しました。" : action === "publish" ? "公開版を更新しました。" : "公開を停止しました。");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "更新できませんでした。");
    } finally { setBusy(false); }
  }

  return <div className="mt-3 space-y-3">
    <div className="flex flex-wrap items-center gap-3">
      {(["b2c", "b2b"] as const).map((key) => {
        const status = data?.channels[key].status ?? initialStatuses?.[key];
        return status ? <span key={key}>{channelLabels[key]} · {statusLabels[status]}</span> : null;
      })}
      <button type="button" className={button} disabled={busy} onClick={() => data ? setOpen(!open) : void load()}>
        {open && data ? "編集を閉じる" : "公開事例を編集"}
      </button>
    </div>
    <p role="status" className="text-sm text-slate-700">{busy ? "処理中…" : message}</p>
    {conflict && <button type="button" className={button} disabled={busy}
      onClick={() => { if (window.confirm("未保存の入力を破棄して、最新の下書きを開きますか？")) void load(); }}>
      最新の下書きを開く
    </button>}
    {open && data && state && <fieldset disabled={busy} className="space-y-3 rounded border bg-slate-50 p-3 text-sm">
      <legend className="sr-only">公開事例の編集</legend>
      <div className="flex flex-wrap gap-2">{(["b2c", "b2b"] as const).map((key) => (
        <button key={key} type="button" aria-pressed={channel === key} className={`${button} ${channel === key ? "bg-blue-800 text-white" : ""}`}
          onClick={() => setChannel(key)}>{channelLabels[key]}</button>
      ))}</div>
      <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {(Object.keys(labels) as Array<keyof typeof labels>).map((key) => {
          const update = (value: string) => change({ ...state.content, fields: { ...state.content.fields, [key]: value } });
          const excluded = state.content.excludedFields ?? [];
          return <div key={key} className={key === "body" ? "sm:col-span-2 lg:col-span-3" : ""}>
            <label className="inline-flex items-center gap-1.5">
              <input type="checkbox" aria-label={`${labels[key]}を掲載`} checked={!excluded.includes(key)}
                onChange={(event) => change({ ...state.content, excludedFields: event.target.checked
                  ? excluded.filter((field) => field !== key) : [...excluded, key] })} />
              {labels[key]}
            </label>
            {key === "body"
              ? <textarea aria-label={labels[key]} className={input} rows={3} maxLength={fieldLimits[key]} value={state.content.fields[key]} onChange={(event) => update(event.target.value)} />
              : <input aria-label={labels[key]} className={input} maxLength={fieldLimits[key]} value={state.content.fields[key]} onChange={(event) => update(event.target.value)} />}
          </div>;
        })}
      </div>
      {(["work", "parts"] as const).map((kind) => <LineEditor key={kind} kind={kind} lines={state.content[kind]}
        work={state.content.work} sources={data.sources} channel={channel}
        onChange={(lines) => change({ ...state.content, [kind]: lines })} />)}
      <PhotoEditor key={channel} data={data} content={state.content} onChange={change} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} aria-expanded={preview} onClick={() => setPreview(!preview)}>公開プレビュー</button>
        <button type="button" className={button} onClick={() => void submit("save")}>下書き保存</button>
        <button type="button" className={`${button} bg-blue-800 text-white`} onClick={() => void submit("publish")}>
          {state.status === "PUBLISHED" ? "公開版を更新" : "公開"}
        </button>
        {state.status === "PUBLISHED" && <button type="button" className={button} onClick={() => void submit("unpublish")}>公開停止</button>}
      </div>
      {preview && <CasePreview key={channel} content={state.content} channel={channel} data={data} />}
    </fieldset>}
  </div>;
}
