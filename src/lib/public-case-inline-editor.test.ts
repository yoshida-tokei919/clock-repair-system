import assert from "node:assert/strict";
import test from "node:test";
import {
  formatPublicCaseRef, makeCaseDrafts, resolveCaseRefFields, restoreSavedCasePhotos,
  selectCasePhoto, setCasePrimaryPhoto, updateCaseDraft,
  type CasePhoto, type InlineCaseData,
} from "./public-case-inline-editor";

const front: CasePhoto = { id: 1, stage: "COMPLETION", category: "FRONT", previewable: true, publicCaseVisible: true };
const back: CasePhoto = { ...front, id: 2, category: "BACK" };
const privatePhoto: CasePhoto = { ...front, id: 3, publicCaseVisible: false };
const legacy: CasePhoto = { ...front, id: 4, previewable: false };
const seed = { workNames: ["オーバーホール"], partNames: ["パッキン"], body: "" };
const data: InlineCaseData = {
  fields: { brand: "ブランド A", model: "モデル A", modelRef: "M-1", caseRef: "", caliber: "C-1" },
  photos: [front, back, privatePhoto, legacy],
  channels: { b2b: seed, b2c: seed },
};

test("populated watch fields and work/part names are checked and new photos are unchecked", () => {
  for (const draft of Object.values(makeCaseDrafts(data))) {
    assert.deepEqual(draft.workNames, [{ value: "オーバーホール", included: true }]);
    assert.deepEqual(draft.partNames, [{ value: "パッキン", included: true }]);
    assert.equal(draft.fields.modelRef.included, true);
    assert.equal(draft.fields.caseRef.included, false);
    assert.deepEqual(draft.photos, { photoIds: [], primaryPhotoId: null });
  }
});

test("display Ref combines distinct values and omits blank values", () => {
  assert.equal(formatPublicCaseRef(" 3520.50 ", " 175.0084 "), "3520.50 175.0084");
  assert.equal(formatPublicCaseRef("M-1", " M-1 "), "M-1");
  assert.equal(formatPublicCaseRef("", "C-2"), "C-2");
  assert.equal(formatPublicCaseRef("M-1", " "), "M-1");
  assert.equal(formatPublicCaseRef(" ", ""), "");
});

test("saved Ref defaults split only a known combined value and preserve edited legacy values", () => {
  const original = { modelRef: "3520.50", caseRef: "175.0084" };
  const restore = (saved: string | null) => resolveCaseRefFields(saved, original.modelRef, original.caseRef);
  assert.deepEqual(restore(null), original);
  assert.deepEqual(restore("3520.50"), original);
  assert.deepEqual(restore("3520.50 175.0084"), original);
  assert.deepEqual(restore("175.0084"), { modelRef: "", caseRef: "175.0084" });
  assert.deepEqual(restore("EDITED 175.0084"), { modelRef: "EDITED 175.0084", caseRef: "" });
  assert.deepEqual(restore(" EDITED / OTHER "), { modelRef: " EDITED / OTHER ", caseRef: "" });
  assert.deepEqual(restore(""), { modelRef: "", caseRef: "" });
});

test("only eligible photos can be selected and removing the primary clears it", () => {
  const empty = makeCaseDrafts(data).b2b.photos;
  assert.equal(selectCasePhoto(empty, privatePhoto, true), empty);
  assert.equal(selectCasePhoto(empty, legacy, true), empty);
  assert.equal(setCasePrimaryPhoto(empty, front.id), empty);
  const one = selectCasePhoto(empty, front, true);
  assert.deepEqual(selectCasePhoto(one, front, true).photoIds, [front.id]);
  const two = setCasePrimaryPhoto(selectCasePhoto(one, back, true), front.id);
  assert.deepEqual(selectCasePhoto(two, front, false), { photoIds: [back.id], primaryPhotoId: null });
});

test("saved photo selections are restored only for their channel and eligible source photos", () => {
  const drafts = makeCaseDrafts({
    ...data,
    channels: { ...data.channels, b2c: { ...seed, photos: { photoIds: [1, 3, 4, 5], primaryPhotoId: 3 } } },
  });
  assert.deepEqual(drafts.b2b.photos, { photoIds: [], primaryPhotoId: null });
  assert.deepEqual(drafts.b2c.photos, { photoIds: [1], primaryPhotoId: null });
});

test("unresolved saved snapshots are counted even when they have no source metadata or an ineligible source", () => {
  const photos = [front, back, privatePhoto, legacy].map((photo) => ({ ...photo, storageKey: `photo-${photo.id}` }));
  const snapshot = (sourceId: number, isPrimary = false) => ({
    url: `/api/public-case-images/50?sourceRepairPhotoId=${sourceId}`, storagePath: null, isPrimary,
  });
  assert.deepEqual(restoreSavedCasePhotos([
    snapshot(1, true),
    { url: null, storagePath: "photo-2", isPrimary: false },
    { url: null, storagePath: null, isPrimary: false },
    { url: null, storagePath: "unknown", isPrimary: false },
    snapshot(3),
    snapshot(4),
    snapshot(99),
  ], photos), { photoIds: [1, 2], primaryPhotoId: 1, unresolvedSnapshotCount: 5 });
  assert.deepEqual(restoreSavedCasePhotos([snapshot(3, true)], photos), {
    photoIds: [], primaryPhotoId: null, unresolvedSnapshotCount: 1,
  });
});

test("channel edits do not affect the other channel or the other Ref field", () => {
  const initial = makeCaseDrafts(data);
  assert.notEqual(initial.b2b.workNames[0], initial.b2c.workNames[0]);
  assert.notEqual(initial.b2b.partNames[0], initial.b2c.partNames[0]);
  const editedB2b = updateCaseDraft(initial, "b2b", (draft) => ({
    ...draft,
    fields: { ...draft.fields, caseRef: { value: "NEW", included: true } },
    workNames: [{ value: "作業", included: false }],
    partNames: [{ value: "部品", included: false }],
    body: "B2B本文",
    photos: setCasePrimaryPhoto(selectCasePhoto(draft.photos, front, true), front.id),
  }));
  const edited = updateCaseDraft(editedB2b, "b2c", (draft) => ({
    ...draft, photos: setCasePrimaryPhoto(selectCasePhoto(draft.photos, back, true), back.id),
  }));
  assert.equal(editedB2b.b2c, initial.b2c);
  assert.equal(edited.b2b, editedB2b.b2b);
  assert.deepEqual(edited.b2b.fields.modelRef, initial.b2b.fields.modelRef);
  assert.equal(edited.b2b.photos.primaryPhotoId, front.id);
  assert.equal(edited.b2c.photos.primaryPhotoId, back.id);
});
