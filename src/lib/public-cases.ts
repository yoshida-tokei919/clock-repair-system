import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { caseId, caseSearchKey, channelColumns, fieldLimits } from "./public-case-channels";
import type { CaseChannel } from "./public-case-inline-editor";
import { businessCaseSelect, generalCaseSelect, projectBusinessCase, projectGeneralCase } from "./public-case-projection";

const galleryTake = 30;
const copyKeyword = "コピー";
const receivedOrder = [{ receivedDate: "desc" }, { id: "asc" }] satisfies Prisma.PublicCaseOrderByWithRelationInput[];
const notNull = <T>(value: T | null): value is T => value !== null;
type Where = Prisma.PublicCaseWhereInput;
export type B2CPublicCaseDetail = NonNullable<ReturnType<typeof projectGeneralCase>>;
export type B2CPublicCaseForGallery = B2CPublicCaseDetail;
export type B2CRelatedPublicCase = B2CPublicCaseDetail;
export type B2BPublicCaseForBizPage = NonNullable<ReturnType<typeof projectBusinessCase>>;
export type PublicCaseBrandOption = { value: string; label: string; caseCount: number };

function isLocalDatabaseUrl() {
  return /(?:localhost|127\.0\.0\.1|host\.docker\.internal)/.test(process.env.DATABASE_URL ?? "");
}

export function normalizePublicCaseSearchQuery(value?: string | null) {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, 80);
}

export function normalizePublicCaseBrandFilter(value?: string | null) {
  return (value ?? "").trim().slice(0, fieldLimits.brand);
}
const contains = (value: string) => ({ contains: value, mode: "insensitive" as const });

function legacyIdentity(value: string): Where[] {
  return [
    { searchText: contains(value) }, { brandDisplayName: contains(value) },
    { brandName: contains(value) }, { brandNameKana: contains(value) },
    { modelName: contains(value) }, { ref: contains(value) }, { caliber: contains(value) },
  ];
}

function legacyWorks(value: string): Where[] {
  return [
    { workItems: { some: { OR: [
      { b2bDisplayName: contains(value) }, { b2cDisplayName: contains(value) }, { normalizedWorkName: contains(value) },
    ] } } },
    { partItems: { some: { OR: [
      { displayName: contains(value) }, { normalizedSourceText: contains(value) },
    ] } } },
  ];
}

function legacyCopyFilter(): Where {
  const nullable = { contains: copyKeyword, not: null };
  return { NOT: { OR: [
    { searchText: nullable }, { brandDisplayName: nullable }, { brandName: nullable }, { brandNameKana: nullable },
    { modelName: nullable }, { ref: nullable }, { caliber: nullable },
    { workItems: { some: { OR: [
      { b2bDisplayName: nullable }, { b2cDisplayName: nullable }, { normalizedWorkName: nullable },
    ] } } },
    { partItems: { some: { OR: [
      { displayName: nullable }, { normalizedSourceText: { contains: copyKeyword } },
    ] } } },
  ] } };
}

function active(channel: CaseChannel, allowLocal = false): Where {
  const columns = channelColumns[channel];
  return {
    OR: [
      { sourceType: "WEB_APP", [columns.published]: { not: Prisma.DbNull }, [columns.status]: "PUBLISHED" },
      { AND: [
        { [columns.published]: { equals: Prisma.DbNull } },
        legacyCopyFilter(),
        channel === "b2c" ? { showPriceB2c: false } : {},
        allowLocal && isLocalDatabaseUrl()
          ? { OR: [{ [columns.status]: "PUBLISHED", reviewStatus: "APPROVED" }, { sourceType: "FMP" }] }
          : { [columns.status]: "PUBLISHED", reviewStatus: "APPROVED" },
      ] },
    ],
  };
}

function channelFilter(channel: CaseChannel, snapshot: Prisma.JsonFilter, legacy: Where): Where {
  const published = channelColumns[channel].published;
  return { OR: [
    { [published]: snapshot },
    { AND: [{ [published]: { equals: Prisma.DbNull } }, legacy] },
  ] };
}

function searchFilter(channel: CaseChannel, path: string, query: string, legacy: Where): Where {
  return channelFilter(channel, { path: ["search", path], string_contains: caseSearchKey(query) }, legacy);
}

export function buildB2CGalleryWhere(query = "", brand = ""): Where {
  query = normalizePublicCaseSearchQuery(query);
  brand = normalizePublicCaseBrandFilter(brand);
  const clauses = [active("b2c", true)];
  if (query) clauses.push(searchFilter("b2c", "all", query, { OR: legacyIdentity(query) }));
  if (brand) clauses.push(channelFilter("b2c", { path: ["fields", "brand"], equals: brand }, { brandName: brand }));
  return { AND: clauses };
}

export async function getB2CPublicCasesPage(query = "", brand = "", offset = 0) {
  const where = buildB2CGalleryWhere(query, brand);
  const skip = Number.isSafeInteger(offset) && offset > 0 ? Math.min(offset, 100000) : 0;
  const [total, rows] = await prisma.$transaction([
    prisma.publicCase.count({ where }),
    prisma.publicCase.findMany({ where, select: generalCaseSelect, orderBy: receivedOrder, skip, take: galleryTake }),
  ]);
  return { total, cases: rows.map(projectGeneralCase).filter(notNull) };
}

export function getB2CPublishedCaseCount() {
  return prisma.publicCase.count({ where: buildB2CGalleryWhere() });
}

export async function getB2CPublicCasesForGallery(query = "", brand = "") {
  return (await getB2CPublicCasesPage(query, brand)).cases;
}

export function toGalleryCard(publicCase: B2CPublicCaseForGallery) {
  return {
    id: publicCase.id, brandDisplayName: publicCase.brandDisplayName, brandName: publicCase.brandName,
    modelName: publicCase.modelName, ref: publicCase.ref, caliber: publicCase.caliber,
    title: publicCase.title, workItems: publicCase.workItems,
    images: publicCase.images.slice(0, 1).map(({ url }) => ({ url })),
  };
}

export type GalleryCard = ReturnType<typeof toGalleryCard>;

export type PublicCaseBizFilters = { q: string; brand: string; model: string; ref: string; cal: string; work: string };

export function normalizePublicCasePage(value?: string | null): number {
  const parsed = Number(value);
  return value && /^\d+$/.test(value) && Number.isSafeInteger(parsed) && parsed > 0 ? Math.min(parsed, 100000) : 1;
}

export function normalizePublicCasePageSize(value?: string | null): 30 | 50 | 100 {
  return value === "50" ? 50 : value === "100" ? 100 : 30;
}

export function parsePublicCaseGalleryOffset(value: string | null): number | null {
  if (value === null) return 0;
  if (!/^\d{1,6}$/.test(value) || Number(value) > 100000) return null;
  return Number(value);
}

export function buildPublicCaseBizWhere(filters: PublicCaseBizFilters): Where {
  const { q, brand, model, ref, cal, work } = filters;
  const clauses: Where[] = [q ? searchFilter("b2b", "all", q, { OR: [...legacyIdentity(q), ...legacyWorks(q)] }) : {}];
  if (brand) clauses.push(searchFilter("b2b", "brand", brand, { OR: [
    { brandName: contains(brand) }, { brandDisplayName: contains(brand) }, { brandNameKana: contains(brand) },
  ] }));
  if (model) clauses.push(searchFilter("b2b", "model", model, { modelName: contains(model) }));
  if (ref) clauses.push(searchFilter("b2b", "ref", ref, { ref: contains(ref) }));
  if (cal) clauses.push(searchFilter("b2b", "cal", cal, { caliber: contains(cal) }));
  if (work) clauses.push(searchFilter("b2b", "work", work, { OR: [{ searchText: contains(work) }, ...legacyWorks(work)] }));
  return { AND: clauses };
}

export async function getB2CBrandOptionsForGallery() {
  const rows = await prisma.publicCase.findMany({
    where: active("b2c", true),
    select: { brandName: true, brandDisplayName: true, b2cPublished: true },
    orderBy: receivedOrder,
    take: 5000,
  });
  const map = new Map<string, PublicCaseBrandOption>();
  for (const row of rows) {
    const snapshot = row.b2cPublished as { fields?: { brand?: unknown } } | null;
    const brand = snapshot?.fields?.brand;
    const value = (snapshot ? typeof brand === "string" ? brand : "" : row.brandName ?? "").trim();
    if (!value) continue;
    const label = snapshot ? value : row.brandDisplayName?.trim() || value;
    const current = map.get(value);
    if (current) {
      current.caseCount++;
      if (label.includes("（") && !current.label.includes("（")) current.label = label;
    } else {
      map.set(value, { value, label, caseCount: 1 });
    }
  }
  return [...map.values()].sort((a, b) => b.caseCount - a.caseCount || a.label.localeCompare(b.label, "ja"));
}

export async function getLatestB2CPublicCasesForHome(limit = 30) {
  const cases: B2CPublicCaseForGallery[] = [];
  const take = Math.min(Math.max(0, Math.trunc(limit)), galleryTake);
  let skip = 0;
  while (cases.length < take) {
    const rows = await prisma.publicCase.findMany({
      where: { AND: [active("b2c"), { images: { some: { OR: [
        { audience: "B2C" }, { audience: null, url: { not: null } },
      ] } } }] },
      select: generalCaseSelect,
      orderBy: [{ b2cPublishedAt: { sort: "desc", nulls: "last" } }, { id: "desc" }],
      skip, take: galleryTake,
    });
    cases.push(...rows.map(projectGeneralCase).filter(notNull).filter(({ images }) => images.length).slice(0, take - cases.length));
    skip += rows.length;
    if (rows.length < galleryTake) break;
  }
  return cases;
}

export async function getB2BPublicCasesForBizPage(filters: PublicCaseBizFilters, requestedPage = 1, pageSize: 30 | 50 | 100 = 30) {
  const search = buildPublicCaseBizWhere(filters);
  let where: Where = { AND: [active("b2b"), search] };
  let total = await prisma.publicCase.count({ where });
  if (total === 0 && isLocalDatabaseUrl()) {
    where = { AND: [active("b2b", true), { sourceType: "FMP" }, search] };
    total = await prisma.publicCase.count({ where });
  }
  const page = Math.min(requestedPage, Math.max(1, Math.ceil(total / pageSize)));
  const rows = await prisma.publicCase.findMany({
    where, select: businessCaseSelect, orderBy: receivedOrder, skip: (page - 1) * pageSize, take: pageSize,
  });
  return { cases: rows.map(projectBusinessCase).filter(notNull), total, page, pageSize };
}

export async function getB2BPublicCaseDetail(id: string) {
  const numeric = Number(id);
  if (!caseId(numeric)) return null;
  const row = await prisma.publicCase.findFirst({ where: { id: numeric, AND: [active("b2b", true)] }, select: businessCaseSelect });
  return row ? projectBusinessCase(row) : null;
}

export async function getB2CPublicCaseDetail(id: string) {
  const numeric = Number(id);
  if (!caseId(numeric)) return null;
  const row = await prisma.publicCase.findFirst({ where: { id: numeric, AND: [active("b2c", true)] }, select: generalCaseSelect });
  return row ? projectGeneralCase(row) : null;
}

export async function getRelatedB2CPublicCases(current: B2CPublicCaseDetail): Promise<B2CRelatedPublicCase[]> {
  const key = (text?: string | null) => text?.trim().toLowerCase() || "";
  const names = new Set(current.workItems.map((item) => key(item.b2cDisplayName)).filter(Boolean));
  const signals: Where[] = [];
  if (current.modelName) signals.push(searchFilter("b2c", "model", current.modelName, { modelName: contains(current.modelName) }));
  if (current.caliber) signals.push(searchFilter("b2c", "cal", current.caliber, { caliber: contains(current.caliber) }));
  if (current.brandName) signals.push(channelFilter("b2c", { path: ["fields", "brand"], equals: current.brandName }, { brandName: contains(current.brandName) }));
  for (const name of [...names].slice(0, 20)) {
    signals.push(searchFilter("b2c", "work", name, { workItems: { some: {
      isPublishable: true, OR: [{ b2cDisplayName: contains(name) }, { normalizedWorkName: contains(name) }],
    } } }));
  }
  if (!signals.length) return [];
  const rows = await prisma.publicCase.findMany({
    where: { id: { not: current.id }, AND: [active("b2c", true), { OR: signals }] },
    select: generalCaseSelect, orderBy: receivedOrder, take: 50,
  });
  const scoreMatch = (a: string | null, b: string | null, points: number) => key(a) && key(a) === key(b) ? points : 0;
  return rows.map(projectGeneralCase).filter(notNull).map((item) => ({
    item,
    score: scoreMatch(current.modelName, item.modelName, 8) + scoreMatch(current.caliber, item.caliber, 4)
      + scoreMatch(current.brandName, item.brandName, 2) + Number(item.workItems.some((line) => names.has(key(line.b2cDisplayName)))),
  })).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score).slice(0, 6).map(({ item }) => item);
}

export function getB2CPublicCaseSitemapEntries() {
  return prisma.publicCase.findMany({
    where: active("b2c"), select: { id: true, updatedAt: true }, orderBy: { id: "asc" },
  });
}
