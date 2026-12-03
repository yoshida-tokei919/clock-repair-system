import type { RepairPhotoCategory, RepairPhotoStage } from "./repair-photo-sharing";

export const caseFieldLabels = {
  brand: "ブランド",
  model: "モデル",
  modelRef: "モデルRef",
  caseRef: "ケースRef",
  caliber: "Cal",
};

export type CaseField = keyof typeof caseFieldLabels;
export type CaseChannel = "b2b" | "b2c";
export type CasePhoto = {
  id: number;
  stage: RepairPhotoStage | null;
  category: RepairPhotoCategory;
  previewable: boolean;
  publicCaseVisible: boolean;
};

type PhotoSelection = { photoIds: number[]; primaryPhotoId: number | null };
type SavedPhotoSelection = PhotoSelection & { unresolvedSnapshotCount?: number };
export type EditableText = { value: string; included: boolean };

export type InlineCaseData = {
  fields: Record<CaseField, string>;
  photos: CasePhoto[];
  channels: Record<CaseChannel, {
    workNames: string[];
    partNames: string[];
    body: string;
    photos?: SavedPhotoSelection;
  }>;
};

export function canSelectCasePhoto(photo: CasePhoto) {
  return photo.previewable && photo.publicCaseVisible;
}

export function makeCaseDrafts(data: InlineCaseData) {
  const selectable = new Set(data.photos.filter(canSelectCasePhoto).map((photo) => photo.id));

  function makeDraft(channel: CaseChannel) {
    const seed = data.channels[channel];
    const fields = {} as Record<CaseField, EditableText>;
    for (const key of Object.keys(data.fields) as CaseField[]) {
      const value = data.fields[key];
      fields[key] = { value, included: Boolean(value.trim()) };
    }
    const photoIds = (seed.photos?.photoIds ?? []).filter((id) => selectable.has(id));
    const primaryPhotoId = seed.photos?.primaryPhotoId ?? null;
    const toEditable = (value: string) => ({ value, included: true });

    return {
      fields,
      workNames: seed.workNames.map(toEditable),
      partNames: seed.partNames.map(toEditable),
      body: seed.body,
      photos: { photoIds, primaryPhotoId: primaryPhotoId !== null && photoIds.includes(primaryPhotoId) ? primaryPhotoId : null },
    };
  }

  return { b2b: makeDraft("b2b"), b2c: makeDraft("b2c") };
}

export type InlineCaseDraft = ReturnType<typeof makeCaseDrafts>[CaseChannel];

export function updateCaseDraft(
  drafts: ReturnType<typeof makeCaseDrafts>,
  channel: CaseChannel,
  update: (draft: InlineCaseDraft) => InlineCaseDraft,
) {
  return { ...drafts, [channel]: update(drafts[channel]) };
}

export function selectCasePhoto(selection: PhotoSelection, photo: CasePhoto, selected: boolean): PhotoSelection {
  if (!canSelectCasePhoto(photo)) return selection;
  const photoIds = selected
    ? [...new Set([...selection.photoIds, photo.id])]
    : selection.photoIds.filter((id) => id !== photo.id);
  return {
    photoIds,
    primaryPhotoId: !selected && selection.primaryPhotoId === photo.id ? null : selection.primaryPhotoId,
  };
}

export function setCasePrimaryPhoto(selection: PhotoSelection, photoId: number): PhotoSelection {
  return selection.photoIds.includes(photoId) ? { ...selection, primaryPhotoId: photoId } : selection;
}

export function formatPublicCaseRef(modelRef: string, caseRef: string): string {
  return [...new Set([modelRef.trim(), caseRef.trim()].filter(Boolean))].join(" ");
}

export function resolveCaseRefFields(savedRef: string | null | undefined, modelRef: string, caseRef: string) {
  const original = { modelRef: modelRef.trim(), caseRef: caseRef.trim() };
  const saved = savedRef?.trim();
  if (saved === "") return { modelRef: "", caseRef: "" };
  if (saved === undefined || saved === original.modelRef || saved === formatPublicCaseRef(modelRef, caseRef)) {
    return original;
  }
  if (saved === original.caseRef) return { modelRef: "", caseRef: original.caseRef };
  // Keep an edited legacy value intact. Its model/case boundary is unknown.
  return { modelRef: savedRef ?? "", caseRef: "" };
}

export function restoreSavedCasePhotos(
  images: { url: string | null; storagePath: string | null; isPrimary: boolean }[],
  photos: (CasePhoto & { storageKey: string })[],
): SavedPhotoSelection {
  const eligible = photos.filter(canSelectCasePhoto);
  const eligibleIds = new Set(eligible.map((photo) => photo.id));
  const eligibleIdByPath = new Map(eligible.map((photo) => [photo.storageKey, photo.id]));
  const selected = new Set<number>();
  let primaryPhotoId: number | null = null;
  let unresolvedSnapshotCount = 0;

  for (const image of images) {
    const sourceId = image.url?.match(/[?&]sourceRepairPhotoId=(\d+)/)?.[1];
    const id = sourceId ? Number(sourceId) : eligibleIdByPath.get(image.storagePath ?? "");
    if (id === undefined || !eligibleIds.has(id)) {
      unresolvedSnapshotCount++;
      continue;
    }
    selected.add(id);
    if (image.isPrimary && primaryPhotoId === null) primaryPhotoId = id;
  }

  return { photoIds: [...selected], primaryPhotoId, unresolvedSnapshotCount };
}
