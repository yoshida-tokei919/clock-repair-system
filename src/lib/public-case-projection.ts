import type { Prisma } from "@prisma/client";
import { readPublication, channelColumns, type ChannelPublication, type PublishedLine } from "./public-case-channels";
import { formatPublicCaseRef, type CaseChannel } from "./public-case-inline-editor";

const order = [{ sortOrder: "asc" }, { id: "asc" }] as const;
const commonSelect = {
  id: true, sourceType: true, brandDisplayName: true, brandName: true,
  modelName: true, ref: true, caliber: true,
  repair: { select: { photoPostingOptOut: true } },
  images: {
    orderBy: [{ isPrimary: "desc" }, ...order],
    select: { id: true, url: true, audience: true },
  },
} satisfies Prisma.PublicCaseSelect;

export const generalCaseSelect = {
  ...commonSelect, b2cPublished: true, b2cSummary: true,
  workItems: {
    where: { isPublishable: true },
    orderBy: [...order],
    select: { id: true, b2cDisplayName: true, normalizedWorkName: true },
  },
  partItems: { orderBy: [...order], select: { id: true, displayName: true } },
} satisfies Prisma.PublicCaseSelect;

export const businessCaseSelect = {
  ...commonSelect, b2bPublished: true, showPriceB2b: true,
  workItems: {
    where: { isPublishable: true },
    orderBy: [...order],
    select: {
      id: true, b2bDisplayName: true, b2cDisplayName: true, normalizedWorkName: true,
      laborPrice: true, showPriceB2b: true,
    },
  },
  partItems: {
    orderBy: [...order],
    select: { id: true, displayName: true, relatedWorkItemId: true, price: true, showPriceB2b: true },
  },
} satisfies Prisma.PublicCaseSelect;

type GeneralRow = Prisma.PublicCaseGetPayload<{ select: typeof generalCaseSelect }>;
type BusinessRow = Prisma.PublicCaseGetPayload<{ select: typeof businessCaseSelect }>;

const trim = (value: unknown) => typeof value === "string" ? value.trim() : "";
const validPrice = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

export function isLegacyPublicImageUrl(url: string | null): url is string {
  if (!url) return false;
  if (/^https?:\/\/[^\\\s]+$/i.test(url)) {
    try {
      const parsed = new URL(url);
      return !parsed.username && !parsed.password;
    } catch {
      return false;
    }
  }
  return /^data:image\/(jpeg|png|webp|gif);base64,[a-z0-9+/=]+$/i.test(url) || /^\/(?!\/)[^\\\s]*$/.test(url);
}

function publicImageUrl(row: GeneralRow | BusinessRow, image: GeneralRow["images"][number]) {
  if (image.audience) return `/api/public-case-images/${image.id}`;
  if (!isLegacyPublicImageUrl(image.url)) return null;
  if (row.sourceType === "WEB_APP" && image.url.startsWith("/api/")) {
    return image.url.split("?")[0] === `/api/public-case-images/${image.id}` ? `/api/public-case-images/${image.id}` : null;
  }
  return image.url;
}

function publicFields(row: GeneralRow | BusinessRow, snapshot: ChannelPublication | null, legacySummary: unknown, channel: CaseChannel) {
  const imagesById = new Map(row.images.map((image) => [image.id, image]));
  const audience = channelColumns[channel].audience;
  const images = snapshot
    ? snapshot.imageIds.flatMap((id) => {
        const image = imagesById.get(id);
        return image && (image.audience === audience || image.audience === null) ? [image] : [];
      })
    : row.images.filter((image) => image.audience === null);
  const publishedImages = row.sourceType === "WEB_APP" && row.repair?.photoPostingOptOut ? [] : images.flatMap((image) => {
    const url = snapshot ? `/api/public-case-images/${image.id}` : publicImageUrl(row, image);
    return url ? [{ id: image.id, url }] : [];
  });
  return {
    id: row.id,
    brandName: snapshot ? snapshot.fields.brand : row.brandName,
    brandDisplayName: snapshot ? snapshot.fields.brand : row.brandDisplayName,
    modelName: snapshot ? snapshot.fields.model : row.modelName,
    ref: snapshot ? formatPublicCaseRef(snapshot.fields.modelRef, snapshot.fields.caseRef) : row.ref,
    caliber: snapshot ? snapshot.fields.caliber : row.caliber,
    title: snapshot?.fields.title ?? "",
    summary: snapshot ? snapshot.fields.body : trim(legacySummary),
    images: snapshot ? publishedImages : publishedImages.slice(0, 1),
  };
}

export function projectGeneralCase(row: GeneralRow) {
  const snapshot = readPublication(row.b2cPublished);
  if (row.b2cPublished !== null && !snapshot) return null;
  return {
    ...publicFields(row, snapshot, row.b2cSummary, "b2c"),
    workItems: snapshot
      ? snapshot.work.map((item, id) => ({ id, isPublishable: true, b2cDisplayName: item.name }))
      : row.workItems.map((item) => ({ id: item.id, isPublishable: true, b2cDisplayName: trim(item.b2cDisplayName) || trim(item.normalizedWorkName) })),
    partItems: snapshot
      ? snapshot.parts.map((item, id) => ({ id, displayName: item.name }))
      : row.partItems.map(({ id, displayName }) => ({ id, displayName })),
  };
}

function snapshotPrice(line: PublishedLine) {
  return validPrice(line.price) ? line.price : null;
}

export function projectBusinessCase(row: BusinessRow) {
  const snapshot = readPublication(row.b2bPublished);
  if (row.b2bPublished !== null && !snapshot) return null;
  const legacyWork = new Set(row.workItems.map(({ id }) => id));
  return {
    ...publicFields(row, snapshot, null, "b2b"),
    workItems: snapshot
      ? snapshot.work.map((item, id) => ({
          id, isPublishable: true, b2bDisplayName: item.name, laborPrice: snapshotPrice(item),
        }))
      : row.workItems.map((item) => ({
          id: item.id, isPublishable: true,
          b2bDisplayName: trim(item.b2bDisplayName) || trim(item.b2cDisplayName) || trim(item.normalizedWorkName),
          laborPrice: row.showPriceB2b && item.showPriceB2b && validPrice(item.laborPrice) ? item.laborPrice : null,
        })),
    partItems: snapshot
      ? snapshot.parts.map((item, id) => ({
          id, displayName: item.name,
          price: Number.isInteger(item.workIndex) && item.workIndex! >= 0 && item.workIndex! < snapshot.work.length ? snapshotPrice(item) : null,
        }))
      : row.partItems.flatMap((item) => row.showPriceB2b && item.showPriceB2b && item.relatedWorkItemId !== null
        && legacyWork.has(item.relatedWorkItemId) && validPrice(item.price)
        ? [{ id: item.id, displayName: trim(item.displayName), price: item.price }]
        : []),
  };
}
