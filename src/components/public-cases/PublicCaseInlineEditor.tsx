"use client";

import { useId, useState } from "react";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { fieldLimits, includedCaseContent, lineSourceKey, photoKey, type ChannelContent, type EditedLine, type LineSource, type SelectedPhoto } from "@/lib/public-case-channels";
import { caseFieldLabels, formatPublicCaseRef, type CaseChannel } from "@/lib/public-case-inline-editor";
import type { CaseManagementData } from "@/lib/public-case-management";
import { repairPhotoCategoryLabels, repairPhotoStageLabels } from "@/lib/repair-photo-sharing";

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

function PhotoThumbnail({ photo, label }: { photo: Pick<SelectedPhoto, "kind" | "id">; label: string }) {
  const src = photoUrl(photo);
  return <Dialog>
    <DialogTrigger asChild>
      <button type="button" aria-label={`${label}を拡大`} className="block w-full cursor-zoom-in rounded bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-700">
        {/* eslint-disable-next-line @next/next/no-img-element -- Use the authorized image endpoint directly. */}
        <img src={src} alt={label} loading="lazy" className="h-24 w-full rounded object-contain" />
      </button>
    </DialogTrigger>
    <DialogContent className="max-w-[min(94vw,64rem)]" aria-describedby={undefined}>
      <DialogTitle>{label}</DialogTitle>
      {/* eslint-disable-next-line @next/next/no-img-element -- Use the authorized image endpoint directly. */}
      <img src={src} alt={label} className="max-h-[75vh] w-full object-contain" />
    </DialogContent>
  </Dialog>;
}

function PhotoEditor({ data, content, onChange }: {
  data: CaseManagementData; content: ChannelContent; onChange: (next: ChannelContent) => void;
}) {
  const mainPhotoGroup = useId();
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
    {!options.length && <p>写真がありません。</p>}
    <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {options.map((option) => {
        const key = photoKey(option);
        const selected = content.photos.find((photo) => photoKey(photo) === key);
        const updateSelection = (include: boolean, confirmed: boolean) => {
          const remaining = content.photos.filter((photo) => photoKey(photo) !== key);
          const photos = include
            ? selected ? content.photos.map((photo) => photoKey(photo) === key ? { ...photo, confirmed } : photo)
              : [...remaining, { kind: option.kind, id: option.id, confirmed }]
            : remaining;
          const mainPhoto = photos.some((photo) => photoKey(photo) === content.mainPhoto)
            ? content.mainPhoto : photos[0] ? photoKey(photos[0]) : null;
          onChange({ ...content, photos, mainPhoto });
        };
        const select = (checked: boolean) => {
          if (checked && option.needsConfirmation && !window.confirm(`${option.label} は通常の公開対象外です。この写真の掲載許可を確認しましたか？`)) return;
          updateSelection(checked, checked && option.needsConfirmation);
        };
        return <div key={key} className="space-y-1 rounded border p-2">
          {option.previewable
            ? <PhotoThumbnail photo={option} label={option.label} />
            : <p className="text-amber-800">プレビューできません</p>}
          <p>{option.label}</p>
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
        ? <PhotoThumbnail key={photoKey(photo)} photo={photo} label={`掲載写真 ${index + 1}`} />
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
      if (!window.confirm(`${channelLabels[channel]}に${detail}\n個人情報や内部情報が含まれていないことを確認しましたか？`)) return;
    }
    if (action === "unpublish" && !window.confirm(`${channelLabels[channel]}の公開を停止しますか？`)) return;
    setBusy(true);
    setMessage("");
    try {
      const response = await fetch(endpoint, {
        method: "PATCH", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel, action, revision, ...(action === "unpublish" ? {} : { content }),
          ...(action === "publish" ? { confirmNoPhotos, confirmPublicContent: true } : {}),
        }),
      });
      const result = await response.json();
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
      <PhotoEditor data={data} content={state.content} onChange={change} />
      <div className="flex flex-wrap gap-2">
        <button type="button" className={button} aria-expanded={preview} onClick={() => setPreview(!preview)}>公開プレビュー</button>
        <button type="button" className={button} onClick={() => void submit("save")}>下書き保存</button>
        <button type="button" className={`${button} bg-blue-800 text-white`} onClick={() => void submit("publish")}>
          {state.status === "PUBLISHED" ? "公開版を更新" : "公開"}
        </button>
        {state.status === "PUBLISHED" && <button type="button" className={button} onClick={() => void submit("unpublish")}>公開停止</button>}
      </div>
      {preview && <CasePreview content={state.content} channel={channel} data={data} />}
    </fieldset>}
  </div>;
}
