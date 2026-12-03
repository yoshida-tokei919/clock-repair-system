import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { Prisma } from "@prisma/client";
import { transpileModule, ModuleKind, ScriptTarget } from "typescript";
import * as caseChannels from "./public-case-channels";
import * as caseProjection from "./public-case-projection";
import { issueB2BCaseSession, verifyB2BCaseSession, b2bSessionMaxAge } from "./b2b-case-session";
import { buildPublication, canReadCaseImage, parseCaseEdit, type ChannelContent, type LineSource } from "./public-case-channels";
import { businessCaseSelect, generalCaseSelect, projectBusinessCase, projectGeneralCase } from "./public-case-projection";
import { buildB2CGalleryWhere, buildPublicCaseBizWhere } from "./public-cases";

function exampleContent(): ChannelContent {
  return {
    fields: { brand: "Example", model: "Model", modelRef: "M1", caseRef: "C2", caliber: "", title: "Repair", body: "Public description" },
    work: [{ source: "line:1", name: "Service", showPrice: false }],
    parts: [{ source: "line:2", name: "Seal", showPrice: false }],
    photos: [], mainPhoto: null,
  };
}

const sampleSources: LineSource[] = [
  { key: "line:1", kind: "work", names: { b2b: "Service", b2c: "Repair" }, amount: 1000, relatedWork: null },
  { key: "line:2", kind: "parts", names: { b2b: "Seal", b2c: "Seal" }, amount: 200, relatedWork: "line:1" },
];

test("signed business cookies reject legacy values, tampering, missing secrets and expiry", () => {
  const now = 1_700_000_000_000;
  const secret = "local-test-secret";
  const cookie = issueB2BCaseSession(secret, now)!;
  assert.equal(verifyB2BCaseSession(cookie, secret, now + (b2bSessionMaxAge - 1) * 1000), true);
  assert.equal(verifyB2BCaseSession(cookie, secret, now + b2bSessionMaxAge * 1000), false);
  assert.equal(verifyB2BCaseSession(cookie, undefined, now), false);
  assert.equal(verifyB2BCaseSession(cookie, "different-local-secret", now), false);
  assert.equal(verifyB2BCaseSession("authenticated", secret, now), false);
  const [expiry, signature] = cookie.split(".");
  const changed = signature[0] === "0" ? "1" : "0";
  assert.equal(verifyB2BCaseSession(`${expiry}.${changed}${signature.slice(1)}`, secret, now), false);
  assert.equal(verifyB2BCaseSession(`${Number(expiry) - 1}.${signature}`, secret, now), false);
  assert.equal(issueB2BCaseSession(undefined, now), null);
});

test("server accepts only scoped editable attributes and explicit publish confirmations", () => {
  const content = exampleContent();
  const form = { channel: "b2c", action: "publish", revision: null, content };
  assert.throws(() => parseCaseEdit(form), /確認/);
  assert.throws(() => parseCaseEdit({ ...form, confirmPublicContent: true }), /写真なし/);
  assert.equal(parseCaseEdit({ ...form, confirmPublicContent: true, confirmNoPhotos: true }).action, "publish");
  assert.throws(() => parseCaseEdit({ ...form, action: "save", content: {
    ...content, work: [{ ...content.work[0], amount: 100 }],
  } }), /許可/);
  assert.throws(() => parseCaseEdit({ ...form, action: "save", content: {
    ...content, work: [{ ...content.work[0], showPrice: true }],
  } }), /価格/);
  assert.throws(() => parseCaseEdit({ ...form, action: "save", content: {
    ...content, mainPhoto: "repair:2", photos: [{ kind: "repair", id: 1, confirmed: true }],
  } }), /メイン/);
  assert.throws(() => parseCaseEdit({ ...form, action: "save", content: {
    ...content, fields: { ...content.fields, body: "w".repeat(4001) },
  } }), /文字数/);
});

test("business prices use positive source values and require a selected parent for part prices", () => {
  const content = exampleContent();
  content.work[0].showPrice = true;
  content.parts[0].showPrice = true;
  const snapshot = buildPublication(content, "b2b", sampleSources, []);
  assert.deepEqual(snapshot.work, [{ name: "Service", price: 1000 }]);
  assert.deepEqual(snapshot.parts, [{ name: "Seal", price: 200, workIndex: 0 }]);
  assert.throws(() => buildPublication({ ...content, work: [] }, "b2b", sampleSources, []), /対応/);
  assert.throws(() => buildPublication(content, "b2b", [{ ...sampleSources[0], amount: 0 }], []), /価格/);
  assert.throws(() => buildPublication(content, "b2b", [], []), /元の/);
  assert.deepEqual(buildPublication(content, "b2c", sampleSources, []).work, [{ name: "Service" }]);
});

const common = {
  id: 12, sourceType: "WEB_APP" as const, receivedDate: null, repair: { photoPostingOptOut: false },
  brandName: "Legacy Brand", brandDisplayName: null, modelName: null, ref: "Legacy Ref", caliber: null,
  images: [
    { id: 30, audience: null, url: "/api/public-case-images/30?sourceRepairPhotoId=500" },
    { id: 31, audience: "B2B" as const, url: null },
    { id: 32, audience: "B2C" as const, url: null },
  ],
};

test("general projection ignores business images and source fields even with injected snapshot data", () => {
  const row = {
    ...common, b2cSummary: { source: "PRIVATE_NOTE" },
    b2cPublished: {
      ...buildPublication(exampleContent(), "b2c", sampleSources, [31, 32, 30]),
      work: [{ name: "Service", price: 18000, source: "PRIVATE_SOURCE" }],
      parts: [{ name: "Seal", price: 5000 }],
      partner: "PRIVATE_PARTNER", serial: "PRIVATE_SERIAL",
    },
    workItems: [], partItems: [],
  };
  const projected = projectGeneralCase(row)!;
  assert.equal(projected.ref, "M1 C2");
  assert.deepEqual(projected.images.map(({ url }) => url), ["/api/public-case-images/32", "/api/public-case-images/30"]);
  assert.doesNotMatch(JSON.stringify(projected), /price|18000|5000|PRIVATE|sourceRepairPhotoId|audience|receivedDate/);
  const generalSelect = JSON.stringify(generalCaseSelect);
  assert.doesNotMatch(generalSelect, /b2b|price|sourceSnapshot|storagePath|customerName/i);
  assert.match(JSON.stringify(businessCaseSelect), /b2bPublished/);
});

test("legacy FMP retains public URL and labels and filters unlinked legacy business prices", () => {
  const legacyImage = { id: 30, audience: null, url: "https://example.test/legacy/30.jpg" };
  assert.equal(caseProjection.isLegacyPublicImageUrl("https://["), false);
  assert.equal(caseProjection.isLegacyPublicImageUrl("DATA:IMAGE/PNG;BASE64,AA=="), true);
  const base = { ...common, sourceType: "FMP" as const, images: [legacyImage] };
  const general = projectGeneralCase({
    ...base, b2cPublished: null, b2cSummary: { private: true },
    workItems: [{ id: 1, b2cDisplayName: "General repair", normalizedWorkName: "Repair" }], partItems: [],
  })!;
  assert.equal(general.summary, "");
  assert.equal(general.images[0].url, legacyImage.url);
  assert.equal(general.workItems[0].b2cDisplayName, "General repair");
  const business = projectBusinessCase({
    ...base, b2bPublished: null, showPriceB2b: true,
    workItems: [{ id: 1, b2bDisplayName: "Work", b2cDisplayName: null, normalizedWorkName: null, laborPrice: 1000, showPriceB2b: true }],
    partItems: [
      { id: 2, displayName: "Linked", relatedWorkItemId: 1, price: 300, showPriceB2b: true },
      { id: 3, displayName: "Excluded work", relatedWorkItemId: 999, price: 400, showPriceB2b: true },
      { id: 4, displayName: "Disabled", relatedWorkItemId: 1, price: 500, showPriceB2b: false },
    ],
  })!;
  assert.deepEqual(business.partItems.map((item) => item.price), [300]);
});

test("legacy WEB_APP publications keep their old image route and ignore later channel copies", () => {
  const row = { ...common, b2cPublished: null, b2cSummary: "Original", workItems: [], partItems: [] };
  const general = projectGeneralCase(row)!;
  assert.deepEqual(general.images, [{ id: 30, url: "/api/public-case-images/30" }]);
  assert.equal(canReadCaseImage({ audience: null, legacyGeneral: true, legacyBusiness: false,
    generalSelected: false, businessSelected: false, optedOut: false, businessSession: false }), true);
});

test("photo access requires the matching channel and a business session for B2B", () => {
  const flags = { legacyGeneral: true, legacyBusiness: true, generalSelected: true, businessSelected: true, optedOut: false };
  assert.equal(canReadCaseImage({ ...flags, audience: "B2B", businessSession: false }), false);
  assert.equal(canReadCaseImage({ ...flags, audience: "B2B", businessSession: true }), true);
  assert.equal(canReadCaseImage({ ...flags, audience: "B2C", generalSelected: false, businessSession: true }), false);
  assert.equal(canReadCaseImage({ ...flags, audience: "B2C", businessSession: false }), true);
  assert.equal(canReadCaseImage({ ...flags, audience: null, optedOut: true, businessSession: true }), false);
});

test("search uses only the selected published snapshot and uses legacy filters when it is absent", () => {
  const general = JSON.stringify(buildB2CGalleryWhere("M1", "Brand"));
  const business = JSON.stringify(buildPublicCaseBizWhere({ q: "words", brand: "brand", model: "M", ref: "C", cal: "Cal", work: "Job" }));
  assert.match(general, /b2cPublished.*string_contains/);
  assert.doesNotMatch(general, /b2[bc]Draft|b2bPublished/);
  assert.match(business, /b2bPublished.*"search","work"/);
  assert.doesNotMatch(business, /b2[bc]Draft|b2cPublished/);
});

test("homepage takes the latest 30 general publications with usable general images", async () => {
  const b2cPublished = buildPublication(exampleContent(), "b2c", sampleSources, [32]);
  const rows = Array.from({ length: 33 }, (_, index) => ({
    ...common, id: index + 1, b2cSummary: null, b2cPublished,
    images: index === 1 ? common.images.filter(({ audience }) => audience === "B2B") : common.images,
    repair: { photoPostingOptOut: index === 0 },
    workItems: [], partItems: [],
  }));
  const calls: { skip: number; take: number; where: object; orderBy: unknown }[] = [];
  const modules: Record<string, unknown> = {
    "@prisma/client": { Prisma },
    "@/lib/prisma": { prisma: { publicCase: {
      findMany: async (query: (typeof calls)[number]) => { calls.push(query); return rows.slice(query.skip, query.skip + query.take); },
    } } },
    "./public-case-channels": caseChannels,
    "./public-case-projection": caseProjection,
  };
  const js = transpileModule(readFileSync("src/lib/public-cases.ts", "utf8"), {
    compilerOptions: { module: ModuleKind.CommonJS, target: ScriptTarget.ES2022 },
  }).outputText;
  const api = {} as typeof import("./public-cases");
  new Function("require", "exports", js)((name: string) => modules[name], api);
  const cases = await api.getLatestB2CPublicCasesForHome(100);
  assert.equal(cases.length, 30);
  assert.equal(cases[0].id, 3);
  assert.equal(cases.at(-1)?.id, 32);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].orderBy, [{ b2cPublishedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }]);
  assert.match(JSON.stringify(calls[0].where), /"b2cPublishStatus":"PUBLISHED"/);
  assert.doesNotMatch(JSON.stringify(calls[0].where), /"b2bPublishStatus"|"audience":"B2B"/);
});
