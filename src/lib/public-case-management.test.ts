import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import * as channels from "./public-case-channels";
import * as inline from "./public-case-inline-editor";
import * as projection from "./public-case-projection";
import * as photoMasks from "./public-case-photo-masks";
import type { PhotoMask } from "./public-case-photo-masks";

function fixture({ fresh = false, legacy = {}, estimateOnly = false }: {
  fresh?: boolean; legacy?: Record<string, unknown>; estimateOnly?: boolean;
} = {}) {
  const copied: string[] = [];
  const copiedMasks: (readonly PhotoMask[] | undefined)[] = [];
  const deleted: string[] = [];
  let optOut = false;
  let failCommit = false;
  let failCopy = false;
  const storageKey = "repairs/12/202612/ab-cd.jpg";
  const saved = {
    id: 8, publicCaseId: 5, audience: null, storagePath: "https://example.test/legacy.jpg",
    url: "https://example.test/legacy.jpg", isPrimary: true,
  };
  const empty = {
    id: 5, updatedAt: new Date("2026-01-01"),
    b2cPublishStatus: "HIDDEN", b2cPublishedAt: null,
    b2bPublishStatus: "HIDDEN", b2bPublishedAt: null,
    b2cPublished: null, b2bPublished: null, b2bDraft: null, b2cDraft: null,
    images: [], workItems: [], partItems: [],
  };
  let record: Record<string, unknown> = fresh ? {} : {
    ...empty,
    b2cPublishStatus: "PUBLISHED", b2cPublishedAt: new Date("2026-02-01"),
    images: [saved], ...legacy,
  };
  let nextImage = 100;
  const tx = {
    $queryRaw: async () => record.id ? [{ id: record.id }] : [],
    repair: { findFirst: async () => ({ id: 12 }), findUnique: async () => ({
      id: 12, photoPostingOptOut: optOut,
      watch: { brand: { name: "Brand" }, model: { name: "Model" } },
      repairLineItems: estimateOnly ? [] : [
        { id: 9, lineType: "LABOR", itemNameSnapshot: "Work", b2bDisplayNameSnapshot: "Trade work", amount: 500, showPriceB2b: true },
        { id: 10, lineType: "PART", itemNameSnapshot: "Part", amount: 200, showPriceB2b: true, relatedWorkLineItemId: 9 },
      ],
      estimate: { items: [{ id: 22, type: "labor", itemName: "Estimate work" }, { id: 23, type: "part", itemName: "Estimate part" }] },
      photos: [
        { id: 7, storageKey, publicCaseVisible: false },
        { id: 8, storageKey: saved.storagePath, publicCaseVisible: false },
      ],
      publicCases: record.id ? [record] : [],
    }) },
    publicCase: {
      create: async () => { record = { ...empty }; return { id: empty.id }; },
      update: async ({ data }: { data: object }) => { record = { ...record, ...data }; },
    },
    publicCaseImage: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const image = { ...data, id: nextImage++ };
        record.images = [...(record.images as object[]), image];
        return image;
      },
      deleteMany: async ({ where }: { where: { id: { in: number[] } } }) => {
        record.images = (record.images as { id: number }[]).filter((image) => !where.id.in.includes(image.id));
      },
    },
  };
  const prisma = {
    ...tx,
    publicCaseImage: { findFirst: async ({ where }: { where: { storagePath: string } }) =>
      (record.images as { storagePath: string }[]).find((image) => image.storagePath === where.storagePath) },
    $transaction: async (action: (db: typeof tx) => Promise<unknown>) => {
      const before = { ...record };
      try {
        const result = await action(tx);
        if (failCommit) throw new Error("mock commit failed");
        return result;
      } catch (error) {
        record = before;
        throw error;
      }
    },
  };
  const modules: Record<string, unknown> = {
    "node:crypto": { randomUUID },
    "@prisma/client": { Prisma },
    "@/lib/prisma": { prisma },
    "./public-case-candidates": { buildCandidateWhere: () => ({}), parseCandidateFilters: () => ({}) },
    "./public-case-channels": channels,
    "./public-case-inline-editor": inline,
    "./public-case-projection": projection,
    "./public-case-photo-masks": photoMasks,
    "./r2-repair-photos": {
      publicCasePhotoObjectKey: (id: number) => `public-cases/${id}/${randomUUID()}.webp`,
      isR2RepairPhotoKey: (value?: string) => value?.startsWith("repairs/") ?? false,
      isR2PublicCasePhotoKey: (value: string) => value?.startsWith("public-cases/") ?? false,
      copyRepairPhotoObjectToPublicCase: async (source: string, destination: string, masks?: readonly PhotoMask[]) => {
        assert.equal(source, storageKey);
        copied.push(destination);
        copiedMasks.push(masks);
        if (failCopy) throw new Error("mock copy failed");
      },
      deleteRepairPhotoObject: async (key: string) => { deleted.push(key); },
    },
  };
  const source = readFileSync("src/lib/public-case-management.ts", "utf8");
  const js = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }).outputText;
  const api = {} as typeof import("./public-case-management");
  new Function("require", "exports", js)((name: string) => modules[name], api);
  async function readPublicImage(id: number) {
    const route = readFileSync("src/app/api/public-case-images/[imageId]/route.ts", "utf8");
    const output = transpileModule(route, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }).outputText;
    const imageModules: Record<string, unknown> = {
      "next/server": { NextResponse: Response },
      "@/actions/auth-actions": { checkB2BSession: async () => false },
      "@/lib/public-case-admin": { hasPublicCaseAdmin: async () => false },
      "@/lib/public-case-channels": channels,
      "@/lib/public-case-projection": projection,
      "@/lib/r2-repair-photos": modules["./r2-repair-photos"],
      "@/lib/prisma": { prisma: { publicCaseImage: { findUnique: async () => {
        const image = (record.images as { id: number }[]).find((image) => image.id === id);
        return image ? { ...image, publicCase: { ...record, sourceType: "WEB_APP" } } : null;
      } } } },
    };
    const imageApi = {} as typeof import("../app/api/public-case-images/[imageId]/route");
    new Function("require", "exports", output)((name: string) => imageModules[name], imageApi);
    return imageApi.GET(new Request(`http://local.test/api/public-case-images/${id}`), { params: Promise.resolve({ imageId: String(id) }) });
  }
  return {
    api, copied, copiedMasks, deleted, readPublicImage, record: () => record,
    optOut: () => { optOut = true; },
    failCommit: () => { failCommit = true; },
    failCopy: () => { failCopy = true; },
  };
}

function edit(channel: "b2c" | "b2b", action: "save" | "publish", revision: string | null, photos: channels.SelectedPhoto[], reviewedOtherPhotos?: true) {
  return channels.parseCaseEdit({
    channel, action, revision,
    content: {
      fields: { brand: channel, model: "", modelRef: "", caseRef: "", caliber: "", title: "", body: channel },
      work: [{ source: "line:9", name: "Work", showPrice: channel === "b2b" }],
      parts: [], photos, mainPhoto: photos[0] ? channels.photoKey(photos[0]) : null,
    },
    ...(action === "publish" ? { confirmPublicContent: true, confirmNoPhotos: photos.length === 0, reviewedOtherPhotos } : {}),
  });
}

const permittedPhoto = { kind: "repair", id: 7, confirmed: true } as const;

for (const first of ["b2c", "b2b"] as const) {
  for (const action of ["save", "publish"] as const) {
    test(`${first} ${action} creates a case and the other channel still reloads its own defaults`, async () => {
      const f = fixture({ fresh: true });
      const other = first === "b2c" ? "b2b" : "b2c";
      const initial = await f.api.getCaseManagement(12);
      assert.equal(initial.caseId, null);
      await f.api.editCaseChannel(12, edit(first, action, null, action === "publish" ? [permittedPhoto] : []));
      const reloaded = await f.api.getCaseManagement(12);
      assert.equal(reloaded.caseId, 5);
      assert.deepEqual(reloaded.channels[other], initial.channels[other]);
      assert.deepEqual(reloaded.channels[other].content.work, [{
        source: "line:9", name: other === "b2b" ? "Trade work" : "Work", showPrice: other === "b2b",
      }]);
      assert.deepEqual(reloaded.channels[other].content.parts, [{ source: "line:10", name: "Part", showPrice: other === "b2b" }]);
      assert.deepEqual(reloaded.savedPhotos, []);
    });
  }
}

test("legacy general edits stay intact and the first business draft uses the linked, priced repair lines", async () => {
  const f = fixture({ legacy: {
    b2cSummary: "旧公開文", ref: "Edited Ref",
    workItems: [{ id: 20, b2cDisplayName: "Edited work", isPublishable: true, attributes: { repairLineItemId: 9 } }],
    partItems: [{ id: 21, displayName: "Edited part", relatedWorkItemId: 20, metadata: { repairLineItemId: 10 } }],
  } });
  const { channels: { b2c, b2b }, sources } = await f.api.getCaseManagement(12);
  assert.equal(b2c.content.fields.body, "旧公開文");
  assert.equal(b2c.content.fields.modelRef, "Edited Ref");
  assert.deepEqual(b2c.content.work, [{ source: "work:20", name: "Edited work", showPrice: false }]);
  assert.deepEqual(b2c.content.parts, [{ source: "part:21", name: "Edited part", showPrice: false }]);
  assert.deepEqual(b2b.content.work, [{ source: "line:9", name: "Trade work", showPrice: true }]);
  assert.deepEqual(channels.buildPublication(b2b.content, "b2b", sources, []).parts, [{ name: "Part", price: 200, workIndex: 0 }]);
  assert.deepEqual(sources.filter((source) => !source.currentKey).map(({ key }) => key), ["line:9", "line:10"]);
  assert.throws(() => channels.buildPublication({ ...b2b.content, work: [...b2b.content.work, ...b2c.content.work] }, "b2b", sources, []), /同じ元明細/);
  assert.equal(f.record().b2cPublishStatus, "PUBLISHED");
  assert.equal(f.record().b2cPublished, null);
});

test("an unpublished counterpart can seed from the estimate without borrowing legacy edits", async () => {
  const f = fixture({ estimateOnly: true, legacy: {
    workItems: [{ id: 20, b2cDisplayName: "Edited work", isPublishable: true, attributes: { estimateItemId: 22 } }],
  } });
  const { channels: { b2c, b2b }, sources } = await f.api.getCaseManagement(12);
  assert.equal(b2c.content.work[0].name, "Edited work");
  assert.deepEqual(b2b.content.work, [{ source: "estimate:22", name: "Estimate work", showPrice: false }]);
  assert.deepEqual(b2b.content.parts, [{ source: "estimate:23", name: "Estimate part", showPrice: false }]);
  assert.equal(sources.find(({ key }) => key === "work:20")?.currentKey, "estimate:22");
});

test("unchecked values survive reload in their own draft and are excluded from publication", async () => {
  const f = fixture({ fresh: true });
  const initial = await f.api.getCaseManagement(12);
  const business = initial.channels.b2b.content;
  const content = {
    ...business, excludedFields: ["brand"],
    work: business.work.map((line) => ({ ...line, included: false })),
  };
  await f.api.editCaseChannel(12, channels.parseCaseEdit({
    channel: "b2b", action: "publish", revision: null, content, confirmPublicContent: true, confirmNoPhotos: true,
  }));
  const reloaded = await f.api.getCaseManagement(12);
  assert.deepEqual(reloaded.channels.b2b.content, content);
  assert.deepEqual(reloaded.channels.b2c.content, initial.channels.b2c.content);
  const snapshot = channels.readPublication(f.record().b2bPublished)!;
  assert.equal(snapshot.fields.brand, "");
  assert.deepEqual(snapshot.work, []);
  assert.deepEqual(snapshot.parts, [{ name: "Part" }]);
  const rechecked = { ...business, parts: business.parts.map((line) => ({ ...line, included: false })) };
  assert.deepEqual(channels.buildPublication(rechecked, "b2b", initial.sources, []).parts, []);
});

test("publishing uses only the selected channel and photos, while draft save preserves the public version", async () => {
  const f = fixture();
  const generalTimestamp = f.record().b2cPublishedAt;
  const saved = await f.api.editCaseChannel(12, edit("b2b", "save", null, [permittedPhoto]));
  assert.equal(f.record().b2bPublishStatus, "HIDDEN");
  assert.equal(f.record().b2bPublished, null);
  assert.equal(f.copied.length, 0);
  await assert.rejects(f.api.editCaseChannel(12, edit("b2b", "publish", null, [permittedPhoto])), { status: 409 });
  const published = await f.api.editCaseChannel(12, edit("b2b", "publish", saved.revision, [permittedPhoto]));
  assert.equal(f.record().b2cPublishedAt, generalTimestamp);
  assert.equal(f.record().b2cPublishStatus, "PUBLISHED");
  assert.equal(f.record().b2cDraft, null);
  assert.equal(f.copied.length, 1);
  assert.equal((f.record().images as Record<string, unknown>[])[1].audience, "B2B");
  const publicVersion = f.record().b2bPublished;
  const next = await f.api.editCaseChannel(12, edit("b2b", "save", published.revision, []));
  assert.equal(f.record().b2bPublished, publicVersion);
  assert.equal(next.publishedAt, published.publishedAt);
  const general = await f.api.editCaseChannel(12, edit("b2c", "publish", null, []));
  assert.equal(general.publishedAt, (generalTimestamp as Date).toISOString());
  assert.equal(f.record().b2bPublished, publicVersion);
  await f.api.editCaseChannel(12, channels.parseCaseEdit({ channel: "b2b", action: "unpublish", revision: next.revision }));
  assert.equal(f.record().b2cPublishStatus, "PUBLISHED");
  assert.equal(f.record().b2bPublishStatus, "HIDDEN");
});

test("photo selection enforces repair ownership, fresh opt-out and per-photo confirmation", async () => {
  const f = fixture();
  await assert.rejects(f.api.editCaseChannel(12, edit("b2b", "publish", null, [{ ...permittedPhoto, id: 99 }])), /所属/);
  await assert.rejects(f.api.editCaseChannel(12, edit("b2b", "publish", null, [{ ...permittedPhoto, confirmed: false }])), /1枚ずつ/);
  await assert.rejects(f.api.editCaseChannel(12, edit("b2c", "save", null, [{ kind: "saved", id: 8, confirmed: false }])), /1枚ずつ/);
  await assert.rejects(f.api.editCaseChannel(12, edit("b2b", "publish", null, [{ kind: "saved", id: 8, confirmed: true }])), /配信できない/);
  const draft = await f.api.editCaseChannel(12, edit("b2b", "save", null, [permittedPhoto]));
  f.optOut();
  await assert.rejects(f.api.editCaseChannel(12, edit("b2b", "publish", draft.revision, [permittedPhoto])), /写真掲載を希望しない/);
  assert.deepEqual(f.copied, []);
});

test("publication failure cleans staged objects and preserves the prior public case", async () => {
  const f = fixture();
  f.failCommit();
  await assert.rejects(f.api.editCaseChannel(12, edit("b2b", "publish", null, [permittedPhoto])), /mock commit/);
  assert.equal(f.record().b2bPublished, null);
  assert.equal(f.record().b2cPublishStatus, "PUBLISHED");
  assert.equal((f.record().images as unknown[]).length, 1);
  assert.deepEqual(f.deleted, f.copied);
  assert.equal(f.deleted.length, 1);
});

const mask: PhotoMask = { x: 0.5, y: 0.5, width: 0.2, height: 0.2, angle: 20, color: "black" };
const maskedPhoto = { ...permittedPhoto, masks: [mask] };

test("deselected masks survive save and reload in their own channel without publishing the photo", async () => {
  const f = fixture({ fresh: true });
  const initial = await f.api.getCaseManagement(12);
  const selected = { ...initial.channels.b2c.content, photos: [maskedPhoto], mainPhoto: "repair:7" };
  const unchecked = channels.updateCasePhotoSelection(selected, permittedPhoto, false, false);
  assert.deepEqual(unchecked.photos, []);
  assert.equal(unchecked.mainPhoto, null);
  assert.deepEqual(unchecked.stashedPhotoMasks, [{ id: 7, masks: [mask] }]);
  assert.deepEqual(channels.updateCasePhotoSelection(unchecked, permittedPhoto, true, true), selected);

  const saved = await f.api.editCaseChannel(12, channels.parseCaseEdit({
    channel: "b2c", action: "save", revision: null, content: unchecked,
  }));
  const reloaded = await f.api.getCaseManagement(12);
  assert.deepEqual(reloaded.channels.b2c.content, unchecked);
  assert.deepEqual(reloaded.channels.b2b, initial.channels.b2b);
  const otherSelection = channels.updateCasePhotoSelection(reloaded.channels.b2b.content, permittedPhoto, true, true);
  assert.deepEqual(otherSelection.photos, [permittedPhoto]);
  const restored = channels.updateCasePhotoSelection(reloaded.channels.b2c.content, permittedPhoto, true, true);
  assert.deepEqual(restored, selected);
  const explicitlyRemoved = { ...restored, photos: [permittedPhoto] };
  const uncheckedAfterRemoval = channels.updateCasePhotoSelection(explicitlyRemoved, permittedPhoto, false, false);
  assert.equal(uncheckedAfterRemoval.stashedPhotoMasks, undefined);

  const published = await f.api.editCaseChannel(12, channels.parseCaseEdit({
    channel: "b2c", action: "publish", revision: saved.revision, content: unchecked,
    confirmNoPhotos: true, confirmPublicContent: true,
  }));
  assert.deepEqual(f.copied, []);
  const snapshot = channels.readPublication(f.record().b2cPublished)!;
  assert.deepEqual(snapshot.imageIds, []);
  assert.doesNotMatch(JSON.stringify(snapshot), /mask|stash/i);
  const restoredAfterPublish = channels.updateCasePhotoSelection((await f.api.getCaseManagement(12)).channels.b2c.content, permittedPhoto, true, true);
  await f.api.editCaseChannel(12, channels.parseCaseEdit({
    channel: "b2c", action: "publish", revision: published.revision, content: restoredAfterPublish, confirmPublicContent: true,
  }));
  assert.deepEqual(f.copiedMasks, [[mask]]);
});

test("the private stash rejects malformed, duplicate and foreign repair photo entries", async () => {
  const f = fixture({ fresh: true });
  const initial = (await f.api.getCaseManagement(12)).channels.b2c.content;
  const entry = { id: 7, masks: [mask] };
  const parse = (stashedPhotoMasks: unknown, content = initial) => channels.parseCaseEdit({
    channel: "b2c", action: "save", revision: null, content: { ...content, stashedPhotoMasks },
  });
  for (const stash of [[{ ...entry, id: 2147483648 }], [entry, entry], [{ ...entry, masks: [] }],
    [{ ...entry, masks: [{ ...mask, x: NaN }] }], Array(channels.maxMaskedDraftPhotos + 1).fill(entry)]) {
    assert.throws(() => parse(stash), /マスク/);
  }
  assert.throws(() => parse([entry], { ...initial, photos: [permittedPhoto], mainPhoto: "repair:7" }), /マスク/);
  await assert.rejects(f.api.editCaseChannel(12, parse([{ ...entry, id: 99 }])), /所属/);
  assert.deepEqual(f.copied, []);
});

test("changing a mask creates a new publication ID and revokes the old unmasked and masked IDs", async () => {
  const f = fixture({ fresh: true });
  const first = await f.api.editCaseChannel(12, edit("b2c", "publish", null, [permittedPhoto]));
  const originalIds = channels.readPublication(f.record().b2cPublished)!.imageIds;
  const second = await f.api.editCaseChannel(12, edit("b2c", "publish", first.revision, [maskedPhoto]));
  const maskedIds = channels.readPublication(f.record().b2cPublished)!.imageIds;
  await f.api.editCaseChannel(12, edit("b2c", "publish", second.revision, [
    { ...maskedPhoto, masks: [{ ...mask, angle: 21 }] },
  ]));
  const snapshot = channels.readPublication(f.record().b2cPublished)!;
  assert.deepEqual(f.copiedMasks, [undefined, [mask], [{ ...mask, angle: 21 }]]);
  assert.equal(new Set(f.copied).size, 3);
  assert.deepEqual(f.deleted, f.copied.slice(0, 2));
  assert.ok([...originalIds, ...maskedIds].every((id) => !snapshot.imageIds.includes(id)));
  assert.equal((await f.readPublicImage(originalIds[0])).status, 404);
  assert.equal((await f.readPublicImage(maskedIds[0])).status, 404);
  assert.deepEqual((f.record().images as { id: number }[]).map(({ id }) => id), snapshot.imageIds);
  assert.doesNotMatch(JSON.stringify(snapshot), /masks|storagePath|sourceRepairPhoto|repairs\//);
  assert.equal((await f.api.getCaseManagement(12)).channels.b2c.content.photos[0].masks?.[0].angle, 21);
});

test("failed masked processing keeps the previous public image and cleans only the staged object", async () => {
  const f = fixture({ fresh: true });
  const first = await f.api.editCaseChannel(12, edit("b2c", "publish", null, [permittedPhoto]));
  const previous = f.record().b2cPublished;
  const previousImages = f.record().images;
  f.failCopy();
  await assert.rejects(f.api.editCaseChannel(12, edit("b2c", "publish", first.revision, [maskedPhoto])), /copy failed/);
  assert.equal(f.record().b2cPublished, previous);
  assert.equal(f.record().images, previousImages);
  assert.deepEqual(f.deleted, [f.copied[1]]);
  assert.deepEqual(f.copiedMasks, [undefined, [mask]]);
});

test("the opposite published channel requires separate review and keeps its own unmasked image", async () => {
  const f = fixture({ fresh: true });
  await f.api.editCaseChannel(12, edit("b2b", "publish", null, [permittedPhoto]));
  const business = f.record().b2bPublished;
  const draft = await f.api.editCaseChannel(12, edit("b2c", "save", null, [maskedPhoto]));
  await assert.rejects(f.api.editCaseChannel(12, edit("b2c", "publish", draft.revision, [maskedPhoto])), { status: 422 });
  assert.deepEqual(f.copiedMasks, [undefined]);
  await f.api.editCaseChannel(12, edit("b2c", "publish", draft.revision, [maskedPhoto], true));
  assert.equal(f.record().b2bPublished, business);
  const { b2b, b2c } = (await f.api.getCaseManagement(12)).channels;
  assert.equal(b2b.content.photos[0].masks, undefined);
  assert.deepEqual(b2c.content.photos[0].masks, [mask]);
  assert.deepEqual(f.deleted, []);
});

test("a legacy publication with an unknown source is flagged and stays available until explicit publish", async () => {
  const f = fixture({ legacy: {
    reviewStatus: "APPROVED", showPriceB2c: false,
    images: [{ id: 8, publicCaseId: 5, audience: null, storagePath: null, url: "https://example.test/legacy.jpg" }],
  } });
  await assert.rejects(f.api.editCaseChannel(12, edit("b2b", "publish", null, [maskedPhoto])), { status: 422 });
  await assert.rejects(f.api.editCaseChannel(12, edit("b2c", "publish", null, [
    maskedPhoto, { kind: "saved", id: 8, confirmed: true },
  ])), /元の修理写真を特定できない/);
  assert.equal(f.record().b2cPublished, null);
  assert.equal(f.record().b2cPublishStatus, "PUBLISHED");
  assert.deepEqual(f.copied, []);
});
