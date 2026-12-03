import { randomUUID } from "node:crypto";
import { Prisma, type PublicCasePublishStatus } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { buildCandidateWhere, parseCandidateFilters } from "./public-case-candidates";
import {
  buildPublication, CaseEditError, channelColumns, photoKey, readPublication,
  type ChannelContent, type ChannelDraft, type LineSource, type parseCaseEdit,
} from "./public-case-channels";
import { resolveCaseRefFields, type CaseChannel } from "./public-case-inline-editor";
import { copyRepairPhotoObjectToPublicCase, deleteRepairPhotoObject, isR2PublicCasePhotoKey, isR2RepairPhotoKey, publicCasePhotoObjectKey } from "./r2-repair-photos";

import { isLegacyPublicImageUrl } from "./public-case-projection";
import { InvalidPhotoMaskError } from "./public-case-photo-masks";

const order = [{ sortOrder: "asc" }, { id: "asc" }] satisfies Prisma.PublicCaseWorkItemOrderByWithRelationInput[];
const name = { select: { name: true } } as const;
const displayName = { select: { name: true, nameJp: true } } as const;
const channels = ["b2c", "b2b"] as const;
const nonempty = (...values: (string | null | undefined)[]) => values.find((value) => value?.trim())?.trim() ?? "";
const positive = (value: number | null) => Number.isSafeInteger(value) && value! > 0 ? value : null;

function readRepair(db: Prisma.TransactionClient, repairId: number) {
  return db.repair.findUnique({
    where: { id: repairId },
    select: {
      id: true, receptionDate: true, photoPostingOptOut: true,
      watch: { select: {
        brand: { select: { name: true, nameJp: true, kana: true } }, model: displayName, modelNameInput: true,
        reference: name, caseReference: name, caliber: name,
      } },
      movementCaliber: name, baseMovementCaliber: name,
      photos: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: {
        id: true, stage: true, category: true, storageKey: true, publicCaseVisible: true,
      } },
      repairLineItems: { orderBy: order, select: {
        id: true, lineType: true, relatedWorkLineItemId: true, amount: true, showPriceB2b: true,
        itemNameSnapshot: true, estimateDisplayNameSnapshot: true, b2bDisplayNameSnapshot: true, b2cDisplayNameSnapshot: true,
      } },
      estimate: { select: { items: { orderBy: { id: "asc" }, select: {
        id: true, type: true, itemName: true, b2cDisplayNameSnapshot: true,
      } } } },
      publicCases: { where: { sourceType: "WEB_APP" }, orderBy: { id: "asc" }, take: 2, include: {
        workItems: { orderBy: order },
        partItems: { orderBy: order },
        images: { orderBy: [{ isPrimary: "desc" }, ...order] },
      } },
    },
  });
}

type Repair = NonNullable<Awaited<ReturnType<typeof readRepair>>>;
type SavedCase = Repair["publicCases"][number];
type SavedImage = SavedCase["images"][number];

function currentSourceKey(metadata: Prisma.JsonValue, kind: LineSource["kind"], current: LineSource[]) {
  if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const { repairLineItemId, estimateItemId } = metadata;
  const key = typeof repairLineItemId === "number" ? `line:${repairLineItemId}` : `estimate:${estimateItemId}`;
  return current.find((source) => source.kind === kind && source.key === key)?.key;
}

function getSources(repair: Repair): LineSource[] {
  const existing = repair.publicCases[0];
  const current: LineSource[] = repair.repairLineItems.map((line) => ({
    key: `line:${line.id}`,
    kind: line.lineType === "LABOR" ? "work" : "parts",
    names: {
      b2b: nonempty(line.b2bDisplayNameSnapshot, line.estimateDisplayNameSnapshot, line.itemNameSnapshot),
      b2c: nonempty(line.b2cDisplayNameSnapshot, line.itemNameSnapshot),
    },
    amount: line.showPriceB2b ? positive(line.amount) : null,
    relatedWork: line.relatedWorkLineItemId ? `line:${line.relatedWorkLineItemId}` : null,
  }));
  if (!current.length) {
    for (const item of repair.estimate?.items ?? []) {
      if (item.type !== "labor" && item.type !== "part") continue;
      current.push({
        key: `estimate:${item.id}`, kind: item.type === "labor" ? "work" : "parts",
        names: { b2b: item.itemName, b2c: nonempty(item.b2cDisplayNameSnapshot, item.itemName) },
        amount: null, relatedWork: null,
      });
    }
  }

  const legacy: LineSource[] = [];
  for (const item of existing?.workItems ?? []) {
    legacy.push({
      key: `work:${item.id}`, kind: "work",
      currentKey: currentSourceKey(item.attributes, "work", current),
      names: {
        b2b: nonempty(item.b2bDisplayName, item.normalizedWorkName, item.sourceText),
        b2c: nonempty(item.b2cDisplayName, item.normalizedWorkName, item.sourceText),
      },
      amount: existing?.showPriceB2b && item.isPublishable && item.reviewStatus === "APPROVED" && item.showPriceB2b ? positive(item.laborPrice) : null,
      relatedWork: null,
    });
  }
  for (const item of existing?.partItems ?? []) {
    legacy.push({
      key: `part:${item.id}`, kind: "parts",
      currentKey: currentSourceKey(item.metadata, "parts", current),
      names: { b2b: nonempty(item.displayName, item.sourceText), b2c: nonempty(item.displayName, item.sourceText) },
      amount: existing?.showPriceB2b && item.reviewStatus === "APPROVED" && item.showPriceB2b ? positive(item.price) : null,
      relatedWork: item.relatedWorkItemId ? `work:${item.relatedWorkItemId}` : null,
    });
  }
  return [...current, ...legacy];
}

function legacySourcePhotoId(image: SavedImage | undefined) {
  const id = image?.url?.match(/[?&]sourceRepairPhotoId=(\d+)/)?.[1];
  return id ? Number(id) : null;
}

function legacyRepairPhoto(repair: Repair, image: SavedImage | undefined) {
  if (!image) return undefined;
  const sourceId = image.sourceRepairPhotoId ?? legacySourcePhotoId(image);
  return repair.photos.find((photo) => photo.id === sourceId) ?? repair.photos.find((photo) => photo.storageKey === image.storagePath);
}

function hasCaseImageObject(image: SavedImage) {
  return isR2PublicCasePhotoKey(image.storagePath) && image.storagePath.startsWith(`public-cases/${image.publicCaseId}/`);
}

function usableLegacyImage(image: SavedImage) {
  return hasCaseImageObject(image) || (isLegacyPublicImageUrl(image.url) && !image.url.startsWith("/api/"));
}

function needsOtherPhotoReview(repair: Repair, existing: SavedCase, channel: CaseChannel, maskedIds: Set<number>) {
  const other = channel === "b2c" ? "b2b" : "b2c";
  const columns = channelColumns[other];
  if (existing[columns.status] !== "PUBLISHED") return false;
  const stored = existing[columns.published];
  const ids = readPublication(stored)?.imageIds;
  const legacyVisible = stored === null && existing.reviewStatus === "APPROVED"
    && (other === "b2b" || !existing.showPriceB2c);
  return existing.images.some((image) => {
    if (image.audience !== columns.audience && image.audience !== null) return false;
    if (!ids?.includes(image.id) && !(legacyVisible && image.audience === null)) return false;
    const sourceId = image.sourceRepairPhotoId ?? legacyRepairPhoto(repair, image)?.id;
    // Old publications may not identify their source. Require review in that case as well.
    return sourceId === undefined || maskedIds.has(sourceId);
  });
}

function legacyContent(repair: Repair, channel: CaseChannel, sources: LineSource[]): ChannelContent {
  const existing = repair.publicCases[0];
  const { watch } = repair;
  const published = existing?.[channelColumns[channel].status] === "PUBLISHED";
  const summary = channel === "b2b" ? existing?.b2bSummary : existing?.b2cSummary;
  function hasLegacyContent(target: CaseChannel) {
    if (!existing) return false;
    const columns = channelColumns[target];
    const title = target === "b2b" ? existing.b2bTitle : existing.b2cTitle;
    const body = target === "b2b" ? existing.b2bSummary : existing.b2cSummary;
    return (!existing[columns.published] && ((existing[columns.status] ?? "HIDDEN") !== "HIDDEN" || Boolean(existing[columns.date])))
      || Boolean(title || body);
  }
  const hasLegacyRows = Boolean(existing?.workItems.length || existing?.partItems.length);
  // The old WEB_APP editor wrote shared rows for B2C, even for an unpublished draft.
  const seedLegacy = hasLegacyContent(channel) || (channel === "b2c" && hasLegacyRows);
  const savedFields = seedLegacy ? existing : undefined;
  const work = sources.filter((line) => line.kind === "work" && (seedLegacy
    ? line.key.startsWith("work:") && (!published || existing?.workItems.some((item) => `work:${item.id}` === line.key && item.isPublishable))
    : !line.key.startsWith("work:")));
  const parts = sources.filter((line) => line.kind === "parts" && (seedLegacy ? line.key.startsWith("part:") : !line.key.startsWith("part:")));
  const workKeys = new Set(work.map((line) => line.key));
  const legacyImages = channel === "b2c" || published ? existing?.images ?? [] : [];
  const photos = legacyImages.filter((image) => image.audience === null).map((image) => ({
    kind: "saved" as const, id: image.id, confirmed: false,
  }));
  return {
    fields: {
      brand: nonempty(savedFields?.brandDisplayName, savedFields?.brandName, watch.brand.nameJp, watch.brand.name),
      model: nonempty(savedFields?.modelName, watch.model?.nameJp, watch.model?.name, watch.modelNameInput),
      ...resolveCaseRefFields(savedFields?.ref, watch.reference?.name ?? "", watch.caseReference?.name ?? ""),
      caliber: nonempty(savedFields?.caliber, repair.movementCaliber?.name, repair.baseMovementCaliber?.name, watch.caliber?.name),
      title: nonempty(channel === "b2b" ? existing?.b2bTitle : existing?.b2cTitle),
      body: typeof summary === "string" ? summary : "",
    },
    work: work.map((line) => ({ source: line.key, name: line.names[channel], showPrice: channel === "b2b" && Boolean(line.amount) })),
    parts: parts.map((line) => ({
      source: line.key, name: line.names[channel],
      showPrice: channel === "b2b" && Boolean(line.amount && line.relatedWork && workKeys.has(line.relatedWork)),
    })),
    photos, mainPhoto: photos[0] ? photoKey(photos[0]) : null,
  };
}

async function eligible(db: Prisma.TransactionClient, repair: Repair) {
  if (repair.publicCases.length > 1) throw new CaseEditError("この修理案件に公開事例が重複しています。", 409);
  return Boolean(repair.publicCases[0] || await db.repair.findFirst({
    where: { id: repair.id, ...buildCandidateWhere(parseCandidateFilters({})) }, select: { id: true },
  }));
}

export async function getCaseManagement(repairId: number) {
  const repair = await readRepair(prisma, repairId);
  if (!repair || !await eligible(prisma, repair)) throw new CaseEditError("編集できる修理事例が見つかりません。", 404);
  const existing = repair.publicCases[0];
  const sources = getSources(repair);
  const photos = repair.photos.map(({ id, stage, category, publicCaseVisible, storageKey }) => ({
    id, stage, category, publicCaseVisible, previewable: isR2RepairPhotoKey(storageKey) && storageKey.startsWith(`repairs/${repair.id}/`),
  }));
  const usableRepairIds = new Set(photos.filter((photo) => photo.previewable).map(({ id }) => id));
  return {
    caseId: existing?.id ?? null,
    optedOut: repair.photoPostingOptOut,
    sources,
    photos,
    savedPhotos: (existing?.images ?? []).filter((image) => image.audience === null).map((image) => ({
      id: image.id, previewable: usableLegacyImage(image),
      needsConfirmation: legacyRepairPhoto(repair, image)?.publicCaseVisible === false,
    })),
    channels: Object.fromEntries(channels.map((channel) => {
      const columns = channelColumns[channel];
      const draft = existing?.[columns.draft] as ChannelDraft | null | undefined;
      const { revision, stashedPhotoMasks, ...content } = draft ?? { ...legacyContent(repair, channel, sources), revision: null };
      const stash = stashedPhotoMasks?.filter(({ id }) => usableRepairIds.has(id));
      return [channel, {
        content: { ...content, ...(stash?.length ? { stashedPhotoMasks: stash } : {}) },
        revision,
        status: existing?.[columns.status] ?? "HIDDEN",
        publishedAt: existing?.[columns.date]?.toISOString() ?? null,
      }];
    })) as Record<CaseChannel, {
      content: ChannelContent; revision: string | null; status: PublicCasePublishStatus; publishedAt: string | null;
    }>,
  };
}

export type CaseManagementData = Awaited<ReturnType<typeof getCaseManagement>>;

async function cleanup(keys: string[]) {
  for (const key of new Set(keys)) {
    try {
      // A connection can drop after COMMIT. Check references even on failure.
      if (isR2PublicCasePhotoKey(key) && !await prisma.publicCaseImage.findFirst({ where: { storagePath: key }, select: { id: true } })) {
        await deleteRepairPhotoObject(key);
      }
    } catch {
      console.error("PublicCase image cleanup pending");
    }
  }
}

export async function editCaseChannel(repairId: number, edit: ReturnType<typeof parseCaseEdit>) {
  const staged: string[] = [];
  try {
    const result = await prisma.$transaction(async (tx) => {
      // Serialize edits and opt-out updates. Lock photo rows before reading permissions.
      await tx.$queryRaw`SELECT "id" FROM "Repair" WHERE "id" = ${repairId} FOR UPDATE`;
      const existingRows = await tx.$queryRaw<{ id: number }[]>`
        SELECT "id" FROM "PublicCase" WHERE "repairId" = ${repairId} AND "sourceType" = 'WEB_APP'
        ORDER BY "id" LIMIT 1 FOR UPDATE`;
      if (edit.action !== "unpublish" && (edit.content.photos.length || edit.content.stashedPhotoMasks?.length)) {
        await tx.$queryRaw`SELECT "id" FROM "RepairPhoto" WHERE "repairId" = ${repairId} FOR SHARE`;
      }
      if (edit.action === "publish" && edit.channel === "b2b") {
        await tx.$queryRaw`SELECT "id" FROM "RepairLineItem" WHERE "repairId" = ${repairId} FOR SHARE`;
      }
      const repair = await readRepair(tx, repairId);
      if (!repair || !await eligible(tx, repair)) throw new CaseEditError("編集できる修理事例が見つかりません。", 404);
      const existing = repair.publicCases[0];
      if (existing?.id !== existingRows[0]?.id) throw new CaseEditError("事例が更新されました。編集画面を開き直してください。", 409);
      const { channel, action } = edit;
      const columns = channelColumns[channel];
      const previous = existing?.[columns.draft] as ChannelDraft | null | undefined;
      if ((previous?.revision ?? null) !== edit.revision) throw new CaseEditError("編集内容が更新されています。最新の下書きを開き直してください。", 409);
      const revision = randomUUID();

      if (action === "unpublish") {
        if (!existing || existing[columns.status] !== "PUBLISHED") throw new CaseEditError("この公開先には公開中の事例がありません。", 409);
        const content = previous ?? legacyContent(repair, channel, getSources(repair));
        await tx.publicCase.update({ where: { id: existing.id }, data: {
          [columns.draft]: { ...content, revision }, [columns.status]: "HIDDEN", updatedAt: existing.updatedAt,
        } });
        return { caseId: existing.id, revision, status: "HIDDEN" as const, publishedAt: existing[columns.date]?.toISOString() ?? null, obsolete: [] };
      }

      const { content } = edit;
      if (repair.photoPostingOptOut && content.photos.length) throw new CaseEditError("写真掲載を希望しない案件には写真を設定できません。");
      const byPhoto = new Map(repair.photos.map((photo) => [photo.id, photo]));
      for (const { id } of content.stashedPhotoMasks ?? []) {
        const key = byPhoto.get(id)?.storageKey;
        if (!isR2RepairPhotoKey(key) || !key.startsWith(`repairs/${repairId}/`)) {
          throw new CaseEditError("下書きに保持した修理写真の所属または保存先を確認できません。");
        }
      }
      const legacy = new Map(existing?.images.filter((image) => image.audience === null).map((image) => [image.id, image]));
      const selected = content.photos.map((item) => {
        const image = item.kind === "saved" ? legacy.get(item.id) : undefined;
        const photo = item.kind === "repair" ? byPhoto.get(item.id) : legacyRepairPhoto(repair, image);
        if (item.kind === "saved" && !image) throw new CaseEditError("保存済み写真の所属を確認できません。");
        if (item.kind === "repair" && (!photo || !isR2RepairPhotoKey(photo.storageKey) || !photo.storageKey.startsWith(`repairs/${repairId}/`))) {
          throw new CaseEditError("修理写真の所属または保存先を確認できません。");
        }
        if (photo?.publicCaseVisible === false && !item.confirmed) throw new CaseEditError("公開対象外の写真は1枚ずつ掲載許可を確認してください。");
        if (action === "publish" && image && (!usableLegacyImage(image) || (channel === "b2b" && !hasCaseImageObject(image)))) {
          throw new CaseEditError("この公開先では配信できない保存済み写真があります。既存の公開版は保持されます。修理写真から選び直してください。");
        }
        return { item, image, photo };
      });
      const sourcePhotos = selected.flatMap(({ photo }) => photo ? [photo.id] : []);
      if (new Set(sourcePhotos).size !== sourcePhotos.length) throw new CaseEditError("同じ写真が複数選択されています。");
      if (action === "publish") {
        const maskedIds = new Set(content.photos.filter((photo) => photo.masks?.length).map((photo) => photo.id));
        if (maskedIds.size && selected.some(({ image, photo }) => image && !photo)) {
          throw new CaseEditError("元の修理写真を特定できない掲載写真があります。選択を外し、必要な写真は修理写真から選び直してください。");
        }
        if (maskedIds.size && existing && !edit.reviewedOtherPhotos && needsOtherPhotoReview(repair, existing, channel, maskedIds)) {
          const other = channel === "b2c" ? "業者向け（B2B）" : "一般向け（B2C）";
          throw new CaseEditError(`${other}に同じ修理写真、または元を特定できない写真が公開中です。`
            + "そちらの公開写真を個別に確認してください。マスクが必要な場合は、先にその公開先で公開を停止してください。"
            + "今回の更新で別の公開先の写真は変わりません。取得済みの写真は回収できません。", 422);
        }
      }
      const publication = buildPublication(content, channel, getSources(repair), []);
      const publicCase = existing ?? await tx.publicCase.create({
        data: {
          sourceType: "WEB_APP", sourceRepairId: String(repairId), repairId,
          receivedDate: repair.receptionDate, brandName: repair.watch.brand.name,
          brandNameKana: repair.watch.brand.kana, showPriceB2b: false, showPriceB2c: false,
        },
        select: { id: true },
      });
      const draft = { ...content, revision };
      const obsolete: string[] = [];
      let status = existing?.[columns.status] ?? "HIDDEN";
      let publishedAt = existing?.[columns.date] ?? null;
      const update: Prisma.PublicCaseUpdateInput = { [columns.draft]: draft, ...(existing ? { updatedAt: existing.updatedAt } : {}) };

      if (action === "publish") {
        const previousImages = existing?.images.filter((image) => image.audience === columns.audience) ?? [];
        for (const { item, image, photo } of selected) {
          if (image) {
            publication.imageIds.push(image.id);
            continue;
          }
          if (!photo) throw new CaseEditError("修理写真が見つかりません。");
          // A source ID alone does not verify the source bytes or the previous mask.
          const storagePath = publicCasePhotoObjectKey(publicCase.id);
          staged.push(storagePath);
          try {
            await copyRepairPhotoObjectToPublicCase(photo.storageKey, storagePath, item.masks);
          } catch (error) {
            if (error instanceof InvalidPhotoMaskError) {
              throw new CaseEditError("写真の範囲外にマスクがあります。修理写真を開き、位置やサイズを調整してください。");
            }
            throw error;
          }
          const copy = await tx.publicCaseImage.create({ data: {
            publicCaseId: publicCase.id, audience: columns.audience, sourceRepairPhotoId: photo.id,
            storagePath, altText: "修理事例の写真", reviewStatus: "APPROVED",
          }, select: { id: true } });
          publication.imageIds.push(copy.id);
        }
        const main = selected.findIndex(({ item }) => photoKey(item) === content.mainPhoto);
        if (main > 0) publication.imageIds.unshift(...publication.imageIds.splice(main, 1));
        const removed = previousImages.filter((image) => !publication.imageIds.includes(image.id));
        if (removed.length) {
          await tx.publicCaseImage.deleteMany({ where: { publicCaseId: publicCase.id, audience: columns.audience, id: { in: removed.map(({ id }) => id) } } });
          obsolete.push(...removed.flatMap(({ storagePath }) => storagePath ? [storagePath] : []));
        }
        if (status !== "PUBLISHED") publishedAt = publishedAt ?? new Date();
        status = "PUBLISHED";
        Object.assign(update, { [columns.published]: publication, [columns.status]: status, [columns.date]: publishedAt });
      }
      await tx.publicCase.update({ where: { id: publicCase.id }, data: update });
      return { caseId: publicCase.id, revision, status, publishedAt: publishedAt?.toISOString() ?? null, obsolete };
    }, { timeout: 60_000 });
    await cleanup(result.obsolete);
    const { obsolete: _obsolete, ...response } = result;
    return response;
  } catch (error) {
    await cleanup(staged);
    if (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code)) {
      throw new CaseEditError("事例が更新されました。編集画面を開き直してください。", 409);
    }
    throw error;
  }
}
