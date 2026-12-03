import { getServerSession } from "next-auth";
import { NextResponse } from "next/server";

import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { buildCandidateWhere, parseCandidateFilters } from "@/lib/public-case-candidates";
import { resolveCaseRefFields, restoreSavedCasePhotos, type InlineCaseData } from "@/lib/public-case-inline-editor";
import { isR2RepairPhotoKey } from "@/lib/r2-repair-photos";

const itemOrder = [{ sortOrder: "asc" }, { id: "asc" }] as const;
const name = { select: { name: true } } as const;
const displayName = { select: { name: true, nameJp: true } } as const;

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const email = (await getServerSession(authOptions))?.user?.email;
  if (!email) return NextResponse.json({ error: "認証が必要です。" }, { status: 401 });
  const admin = await prisma.admin.findUnique({ where: { email }, select: { role: true } });
  if (admin?.role !== "admin") return NextResponse.json({ error: "管理者権限が必要です。" }, { status: 403 });

  const id = Number((await params).id);
  if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) {
    return NextResponse.json({ error: "修理IDが不正です。" }, { status: 400 });
  }

  const repair = await prisma.repair.findFirst({
    where: { id, ...buildCandidateWhere(parseCandidateFilters({})) },
    select: {
      watch: { select: {
        brand: displayName, model: displayName, modelNameInput: true,
        reference: name, caseReference: name, caliber: name,
      } },
      movementCaliber: name,
      baseMovementCaliber: name,
      repairLineItems: { orderBy: [...itemOrder], select: {
        lineType: true, itemNameSnapshot: true,
        estimateDisplayNameSnapshot: true, b2cDisplayNameSnapshot: true,
      } },
      estimate: { select: { items: { orderBy: { id: "asc" }, select: {
        type: true, itemName: true, b2cDisplayNameSnapshot: true,
      } } } },
      photos: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: {
        id: true, stage: true, category: true, publicCaseVisible: true, storageKey: true,
      } },
      publicCases: { where: { sourceType: "WEB_APP" }, orderBy: { id: "asc" }, take: 1, select: {
        brandDisplayName: true, brandName: true, modelName: true, ref: true, caliber: true,
        b2bSummary: true, b2cSummary: true,
        workItems: { orderBy: [...itemOrder], select: {
          b2bDisplayName: true, b2cDisplayName: true, normalizedWorkName: true, sourceText: true,
        } },
        partItems: { orderBy: [...itemOrder], select: { displayName: true, sourceText: true } },
        images: { orderBy: [...itemOrder], select: { url: true, storagePath: true, isPrimary: true } },
      } },
    },
  });
  if (!repair) return NextResponse.json({ error: "編集できる候補が見つかりません。" }, { status: 404 });

  const { watch } = repair;
  const draft = repair.publicCases[0];
  // Structured repair lines take precedence over older estimate snapshots.
  const lines = repair.repairLineItems.length ? repair.repairLineItems : (repair.estimate?.items ?? []).map((item) => ({
    lineType: item.type === "labor" ? "LABOR" : "PART",
    itemNameSnapshot: item.itemName,
    estimateDisplayNameSnapshot: item.itemName,
    b2cDisplayNameSnapshot: item.b2cDisplayNameSnapshot,
  }));
  const workLines = lines.filter((line) => line.lineType === "LABOR");
  const partNames = draft
    ? draft.partItems.map((part) => part.displayName?.trim() || part.sourceText)
    : lines.filter((line) => line.lineType === "PART")
        .map((line) => line.estimateDisplayNameSnapshot?.trim() || line.itemNameSnapshot);
  const b2bWorkNames = draft
    ? draft.workItems.map((work) => work.b2bDisplayName?.trim() || work.normalizedWorkName?.trim() || work.sourceText)
    : workLines.map((line) => line.estimateDisplayNameSnapshot?.trim() || line.itemNameSnapshot);
  const b2cWorkNames = draft
    ? draft.workItems.map((work) => work.b2cDisplayName?.trim() || work.normalizedWorkName?.trim() || work.sourceText)
    : workLines.map((line) => line.b2cDisplayNameSnapshot?.trim() || line.itemNameSnapshot);
  const photos = repair.photos.map((photo) => ({ ...photo, previewable: isR2RepairPhotoKey(photo.storageKey) }));

  const data: InlineCaseData = {
    fields: {
      brand: draft?.brandDisplayName || draft?.brandName || watch.brand.nameJp || watch.brand.name,
      model: draft?.modelName || watch.model?.nameJp || watch.model?.name || watch.modelNameInput || "",
      ...resolveCaseRefFields(draft?.ref, watch.reference?.name ?? "", watch.caseReference?.name ?? ""),
      caliber: draft?.caliber ?? repair.movementCaliber?.name ?? repair.baseMovementCaliber?.name ?? watch.caliber?.name ?? "",
    },
    photos: photos.map(({ storageKey: _storageKey, ...photo }) => photo),
    channels: {
      b2b: { workNames: b2bWorkNames, partNames, body: typeof draft?.b2bSummary === "string" ? draft.b2bSummary : "" },
      b2c: {
        workNames: b2cWorkNames, partNames, body: typeof draft?.b2cSummary === "string" ? draft.b2cSummary : "",
        photos: restoreSavedCasePhotos(draft?.images ?? [], photos),
      },
    },
  };
  return NextResponse.json(data, { headers: { "Cache-Control": "private, no-store" } });
}
