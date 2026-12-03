import { formatPublicCaseRef } from "./public-case-inline-editor";
import type { CaseChannel } from "./public-case-inline-editor";
import { isPhotoMask, maxPhotoMasks, type PhotoMask } from "./public-case-photo-masks";

export const channelColumns = {
  b2c: { draft: "b2cDraft", published: "b2cPublished", status: "b2cPublishStatus", date: "b2cPublishedAt", audience: "B2C" },
  b2b: { draft: "b2bDraft", published: "b2bPublished", status: "b2bPublishStatus", date: "b2bPublishedAt", audience: "B2B" },
} as const;

export const fieldLimits = { brand: 120, model: 160, modelRef: 120, caseRef: 120, caliber: 120, title: 160, body: 4000 };
type Fields = Record<keyof typeof fieldLimits, string>;
export type EditedLine = { source: string | null; name: string; showPrice: boolean; included?: boolean };
export type SelectedPhoto = { kind: "repair" | "saved"; id: number; confirmed: boolean; masks?: PhotoMask[] };
export const maxMaskedDraftPhotos = 60;
export type ChannelContent = {
  fields: Fields;
  excludedFields?: (keyof Fields)[];
  work: EditedLine[];
  parts: EditedLine[];
  photos: SelectedPhoto[];
  stashedPhotoMasks?: { id: number; masks: PhotoMask[] }[];
  mainPhoto: string | null;
};
export type ChannelDraft = ChannelContent & { revision: string };
export type LineSource = {
  key: string;
  kind: "work" | "parts";
  names: Record<CaseChannel, string>;
  amount: number | null;
  relatedWork: string | null;
  currentKey?: string;
};
export type PublishedLine = { name: string; price?: number; workIndex?: number };
export type ChannelPublication = {
  fields: Fields;
  work: PublishedLine[];
  parts: PublishedLine[];
  imageIds: number[];
  search: { all: string; brand: string; model: string; ref: string; cal: string; work: string };
};

export class CaseEditError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new CaseEditError("入力形式が不正です。");
  return value as Record<string, unknown>;
}

function only(input: Record<string, unknown>, fields: string[]) {
  if (Object.keys(input).some((key) => !fields.includes(key))) throw new CaseEditError("許可されていない入力項目があります。");
}

export function caseId(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function checkedText(value: unknown, limit: number, required = false): string {
  if (typeof value !== "string" || value.length > limit || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value) || (required && !value.trim())) {
    throw new CaseEditError("公開文言の形式または文字数を確認してください。");
  }
  return value.trim();
}

export function photoKey(photo: Pick<SelectedPhoto, "kind" | "id">) {
  return `${photo.kind}:${photo.id}`;
}

export function updateCasePhotoSelection(content: ChannelContent, photo: Pick<SelectedPhoto, "kind" | "id">, include: boolean, confirmed: boolean): ChannelContent {
  const key = photoKey(photo);
  const selected = content.photos.find((item) => photoKey(item) === key);
  const stash = content.stashedPhotoMasks ?? [];
  const savedMasks = photo.kind === "repair" ? stash.find(({ id }) => id === photo.id)?.masks : undefined;
  const masks = selected?.masks ?? savedMasks;
  const photos = include
    ? selected ? content.photos.map((item) => item === selected ? { ...item, confirmed } : item)
      : [...content.photos, { kind: photo.kind, id: photo.id, confirmed, ...(masks ? { masks } : {}) }]
    : content.photos.filter((item) => item !== selected);
  const stashedPhotoMasks = photo.kind === "saved" ? stash
    : include ? stash.filter(({ id }) => id !== photo.id)
      : selected?.masks?.length ? [...stash, { id: photo.id, masks: selected.masks }] : stash;
  const { stashedPhotoMasks: _previous, ...rest } = content;
  return {
    ...rest, photos, ...(stashedPhotoMasks.length ? { stashedPhotoMasks } : {}),
    mainPhoto: photos.some((item) => photoKey(item) === content.mainPhoto)
      ? content.mainPhoto : photos[0] ? photoKey(photos[0]) : null,
  };
}

export function caseSearchKey(value: string) {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

function parseContent(value: unknown, channel: CaseChannel): ChannelContent {
  const input = record(value);
  only(input, ["fields", "excludedFields", "work", "parts", "photos", "mainPhoto", "stashedPhotoMasks"]);
  const rawFields = record(input.fields);
  only(rawFields, Object.keys(fieldLimits));
  const fields = Object.fromEntries(Object.entries(fieldLimits).map(([key, max]) => [key, checkedText(rawFields[key], max)])) as Fields;
  const { excludedFields } = input;
  if (excludedFields !== undefined && (!Array.isArray(excludedFields)
    || excludedFields.length > Object.keys(fieldLimits).length
    || excludedFields.some((key) => typeof key !== "string" || !Object.hasOwn(fieldLimits, key))
    || new Set(excludedFields).size !== excludedFields.length)) {
    throw new CaseEditError("表示項目の指定が不正です。");
  }
  function lines(value: unknown): EditedLine[] {
    if (!Array.isArray(value) || value.length > 100) throw new CaseEditError("作業・部品は各100件までです。");
    const seen = new Set<string>();
    return value.map((raw) => {
      const line = record(raw);
      only(line, ["source", "name", "showPrice", "included"]);
      const { source, showPrice, included } = line;
      if (included !== undefined && typeof included !== "boolean") throw new CaseEditError("表示項目の指定が不正です。");
      if (source !== null && (typeof source !== "string" || !/^(line|work|part|estimate):[1-9]\d{0,9}$/.test(source) || seen.has(source))) {
        throw new CaseEditError("作業・部品の参照が不正です。");
      }
      if (typeof source === "string") seen.add(source);
      if (typeof showPrice !== "boolean" || (showPrice && (channel === "b2c" || source === null))) {
        throw new CaseEditError("価格表示の指定が不正です。");
      }
      return { source, name: checkedText(line.name, 200, included !== false), showPrice, ...(included === false ? { included } : {}) };
    });
  }
  if (!Array.isArray(input.photos) || input.photos.length > 30) throw new CaseEditError("写真は30枚までです。");
  const photos: SelectedPhoto[] = input.photos.map((raw) => {
    const photo = record(raw);
    only(photo, ["kind", "id", "confirmed", "masks"]);
    if ((photo.kind !== "repair" && photo.kind !== "saved") || !caseId(photo.id) || typeof photo.confirmed !== "boolean") {
      throw new CaseEditError("写真の指定が不正です。");
    }
    const { masks } = photo;
    if (masks !== undefined && (photo.kind !== "repair" || !Array.isArray(masks)
      || masks.length > maxPhotoMasks || !masks.every(isPhotoMask))) {
      throw new CaseEditError("写真マスクの形式が不正です。修理写真から設定し直してください。");
    }
    return { kind: photo.kind, id: photo.id, confirmed: photo.confirmed, ...(masks?.length ? { masks } : {}) };
  });
  const keys = new Set(photos.map(photoKey));
  const rawStash = input.stashedPhotoMasks === undefined ? [] : input.stashedPhotoMasks;
  if (!Array.isArray(rawStash) || rawStash.length + photos.filter((photo) => photo.masks?.length).length > maxMaskedDraftPhotos) {
    throw new CaseEditError("下書きに保持できるマスク付き写真の上限を超えています。");
  }
  const stashedIds = new Set<number>();
  const stashedPhotoMasks = rawStash.map((raw) => {
    const entry = record(raw);
    only(entry, ["id", "masks"]);
    const { id, masks } = entry;
    if (!caseId(id) || keys.has(`repair:${id}`) || stashedIds.has(id)
      || !Array.isArray(masks) || !masks.length || masks.length > maxPhotoMasks || !masks.every(isPhotoMask)) {
      throw new CaseEditError("下書きの写真マスクの指定が不正です。");
    }
    stashedIds.add(id);
    return { id, masks };
  });
  const { mainPhoto } = input;
  if (keys.size !== photos.length || (photos.length === 0 ? mainPhoto !== null : typeof mainPhoto !== "string" || !keys.has(mainPhoto))) {
    throw new CaseEditError("選択済みの写真からメイン写真を指定してください。");
  }
  return { fields, ...(excludedFields ? { excludedFields: excludedFields as (keyof Fields)[] } : {}),
    work: lines(input.work), parts: lines(input.parts), photos, mainPhoto: mainPhoto as string | null,
    ...(stashedPhotoMasks.length ? { stashedPhotoMasks } : {}) };
}

export function includedCaseContent(content: ChannelContent) {
  const fields = { ...content.fields };
  for (const key of content.excludedFields ?? []) fields[key] = "";
  return { fields, work: content.work.filter((line) => line.included !== false), parts: content.parts.filter((line) => line.included !== false) };
}

export function lineSourceKey(key: string | null, sources: ReadonlyMap<string, LineSource>) {
  return key === null ? null : sources.get(key)?.currentKey ?? key;
}

export function parseCaseEdit(value: unknown) {
  const input = record(value);
  only(input, ["channel", "action", "revision", "content", "confirmNoPhotos", "confirmPublicContent", "reviewedOtherPhotos"]);
  const { channel, action, revision } = input;
  if ((channel !== "b2b" && channel !== "b2c") || (action !== "save" && action !== "publish" && action !== "unpublish")
    || (revision !== null && (typeof revision !== "string" || !/^[a-f0-9-]{36}$/.test(revision)))) {
    throw new CaseEditError("公開先、操作、または編集バージョンが不正です。");
  }
  if (action === "unpublish") {
    only(input, ["channel", "action", "revision"]);
    return { channel, action, revision } as const;
  }
  const content = parseContent(input.content, channel);
  const { reviewedOtherPhotos } = input;
  if (action === "publish") {
    if (input.confirmPublicContent !== true) throw new CaseEditError("公開する内容の確認が必要です。");
    if (input.confirmNoPhotos !== undefined && typeof input.confirmNoPhotos !== "boolean") {
      throw new CaseEditError("写真の確認が不正です。");
    }
    if (!content.photos.length && input.confirmNoPhotos !== true) throw new CaseEditError("写真なしで公開する場合は確認が必要です。");
    if (reviewedOtherPhotos !== undefined && (reviewedOtherPhotos !== true || !content.photos.some((photo) => photo.masks?.length))) {
      throw new CaseEditError("別の公開先の写真確認が不正です。");
    }
    const { fields, work, parts } = includedCaseContent(content);
    const labels = [...Object.values(fields), ...work.map((line) => line.name), ...parts.map((line) => line.name)];
    if (labels.some((value) => value.includes("コピー"))) throw new CaseEditError("コピーを含む事例は公開できません。");
  } else {
    only(input, ["channel", "action", "revision", "content"]);
  }
  return { channel, action, revision, content, reviewedOtherPhotos } as const;
}

export function buildPublication(content: ChannelContent, channel: CaseChannel, sources: LineSource[], imageIds: number[]): ChannelPublication {
  const included = includedCaseContent(content);
  const byKey = new Map(sources.map((line) => [line.key, line]));
  const byWork = new Map(included.work.map((line, index) => [lineSourceKey(line.source, byKey), index]));
  const uncheckedWork = new Set(content.work.filter((line) => line.included === false).map((line) => lineSourceKey(line.source, byKey)));
  function project(lines: EditedLine[], kind: LineSource["kind"]): PublishedLine[] {
    const seen = new Set<string>();
    return lines.map(({ source, name, showPrice }) => {
      const line = source ? byKey.get(source) : undefined;
      if (source && (!line || line.kind !== kind)) throw new CaseEditError("元の作業・部品を確認できません。掲載項目を選び直してください。");
      if (line) {
        const key = line.currentKey ?? line.key;
        if (seen.has(key)) throw new CaseEditError("同じ元明細の掲載項目は1件にしてください。");
        seen.add(key);
      }
      const relatedWork = lineSourceKey(line?.relatedWork ?? null, byKey);
      const workIndex = relatedWork ? byWork.get(relatedWork) : undefined;
      const amount = line?.amount;
      if (channel === "b2b" && showPrice) {
        if (kind === "parts" && relatedWork && workIndex === undefined && uncheckedWork.has(relatedWork)) return { name };
        if (!amount || amount <= 0 || (kind === "parts" && workIndex === undefined)) {
          throw new CaseEditError("参考価格を表示するには、公開可能な価格と対応する掲載作業が必要です。");
        }
        return { name, price: amount, ...(workIndex === undefined ? {} : { workIndex }) };
      }
      return { name };
    });
  }
  const { fields } = included;
  const model = caseSearchKey(fields.model);
  const ref = caseSearchKey(formatPublicCaseRef(fields.modelRef, fields.caseRef));
  const cal = caseSearchKey(fields.caliber);
  const work = caseSearchKey([...included.work, ...included.parts].map((line) => line.name).join(" "));
  const brand = caseSearchKey(fields.brand);
  const all = caseSearchKey([brand, model, ref, cal, fields.title, fields.body, work].join(" "));
  return { fields, work: project(included.work, "work"), parts: project(included.parts, "parts"), imageIds, search: { all, brand, model, ref, cal, work } };
}

// Stored snapshots are read through explicit field projections.
export function readPublication(value: unknown): ChannelPublication | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const snapshot = value as Partial<ChannelPublication>;
  if (!snapshot.fields || !Object.keys(fieldLimits).every((key) => typeof snapshot.fields?.[key as keyof Fields] === "string")
    || !Array.isArray(snapshot.imageIds) || !snapshot.imageIds.every(caseId)
    || !Array.isArray(snapshot.work) || !Array.isArray(snapshot.parts)
    || ![...snapshot.work, ...snapshot.parts].every((line) => line && typeof line.name === "string")) return null;
  return snapshot as ChannelPublication;
}

export function canReadCaseImage(input: {
  audience: "B2B" | "B2C" | null;
  legacyGeneral: boolean;
  legacyBusiness: boolean;
  generalSelected: boolean;
  businessSelected: boolean;
  businessSession: boolean;
  optedOut: boolean;
}) {
  if (input.optedOut) return false;
  if (input.audience === "B2C") return input.generalSelected;
  if (input.audience === "B2B") return input.businessSession && input.businessSelected;
  return input.generalSelected || input.legacyGeneral
    || (input.businessSession && (input.businessSelected || input.legacyBusiness));
}
