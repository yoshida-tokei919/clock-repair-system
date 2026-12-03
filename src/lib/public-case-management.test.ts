import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { ModuleKind, ScriptTarget, transpileModule } from "typescript";
import * as channels from "./public-case-channels";
import * as inline from "./public-case-inline-editor";
import * as projection from "./public-case-projection";

function fixture({ fresh = false, legacy = {}, estimateOnly = false }: {
  fresh?: boolean; legacy?: Record<string, unknown>; estimateOnly?: boolean;
} = {}) {
  const copied: string[] = [];
  const deleted: string[] = [];
  let optOut = false;
  let failCommit = false;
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
    "./r2-repair-photos": {
      publicCasePhotoObjectKey: (id: number) => `public-cases/${id}/${randomUUID()}.webp`,
      isR2RepairPhotoKey: (value: string) => value.startsWith("repairs/"),
      isR2PublicCasePhotoKey: (value: string) => value?.startsWith("public-cases/") ?? false,
      copyRepairPhotoObjectToPublicCase: async (source: string, destination: string) => {
        assert.equal(source, storageKey);
        copied.push(destination);
      },
      deleteRepairPhotoObject: async (key: string) => { deleted.push(key); },
    },
  };
  const source = readFileSync("src/lib/public-case-management.ts", "utf8");
  const js = transpileModule(source, { compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 } }).outputText;
  const api = {} as typeof import("./public-case-management");
  new Function("require", "exports", js)((name: string) => modules[name], api);
  return {
    api, copied, deleted, record: () => record,
    optOut: () => { optOut = true; },
    failCommit: () => { failCommit = true; },
  };
}

function edit(channel: "b2c" | "b2b", action: "save" | "publish", revision: string | null, photos: channels.SelectedPhoto[]) {
  return channels.parseCaseEdit({
    channel, action, revision,
    content: {
      fields: { brand: channel, model: "", modelRef: "", caseRef: "", caliber: "", title: "", body: channel },
      work: [{ source: "line:9", name: "Work", showPrice: channel === "b2b" }],
      parts: [], photos, mainPhoto: photos[0] ? channels.photoKey(photos[0]) : null,
    },
    ...(action === "publish" ? { confirmPublicContent: true, confirmNoPhotos: photos.length === 0 } : {}),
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
