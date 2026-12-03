import { NextResponse } from "next/server";
import { checkB2BSession } from "@/actions/auth-actions";
import { prisma } from "@/lib/prisma";
import { caseId, canReadCaseImage, readPublication } from "@/lib/public-case-channels";
import { hasPublicCaseAdmin } from "@/lib/public-case-admin";
import { isLegacyPublicImageUrl } from "@/lib/public-case-projection";
import { getRepairPhotoSignedReadUrl, isR2PublicCasePhotoKey } from "@/lib/r2-repair-photos";

const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", Vary: "Cookie" };
const missing = () => NextResponse.json({ error: "Not found" }, { status: 404, headers });
const imageTypes = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };

export async function GET(request: Request, { params }: { params: Promise<{ imageId: string }> }) {
  const imageId = Number((await params).imageId);
  if (!caseId(imageId)) return missing();
  const image = await prisma.publicCaseImage.findUnique({
    where: { id: imageId },
    select: { audience: true, storagePath: true, url: true, publicCase: { select: {
      id: true, sourceType: true, b2cPublishStatus: true, b2bPublishStatus: true,
      reviewStatus: true, showPriceB2c: true, b2cPublished: true, b2bPublished: true,
      repair: { select: { photoPostingOptOut: true } },
    } } },
  });
  if (!image) return missing();

  const record = image.publicCase;
  const isWebApp = record.sourceType === "WEB_APP";
  const b2c = record.b2cPublishStatus === "PUBLISHED";
  const b2b = record.b2bPublishStatus === "PUBLISHED";
  const approved = record.reviewStatus === "APPROVED";
  const access = {
    audience: image.audience,
    legacyGeneral: b2c && approved && !record.showPriceB2c && record.b2cPublished === null,
    legacyBusiness: b2b && approved && record.b2bPublished === null,
    generalSelected: isWebApp && b2c && Boolean(readPublication(record.b2cPublished)?.imageIds.includes(imageId)),
    businessSelected: isWebApp && b2b && Boolean(readPublication(record.b2bPublished)?.imageIds.includes(imageId)),
    optedOut: isWebApp && Boolean(record.repair?.photoPostingOptOut),
  };
  const generalAccess = canReadCaseImage({ ...access, businessSession: false });
  if (!generalAccess) {
    const businessAccess = canReadCaseImage({ ...access, businessSession: true }) && await checkB2BSession();
    if (!businessAccess && !await hasPublicCaseAdmin()) return missing();
  }

  if (isR2PublicCasePhotoKey(image.storagePath) && image.storagePath.startsWith(`public-cases/${record.id}/`)) {
    try {
      const signedUrl = await getRepairPhotoSignedReadUrl(image.storagePath);
      const object = await fetch(signedUrl, { cache: "no-store", redirect: "error", signal: request.signal });
      if (!object.ok || !object.body) return missing();
      const extension = image.storagePath.split(".").pop()?.toLowerCase() as keyof typeof imageTypes;
      return new NextResponse(object.body, { headers: { ...headers, "Content-Type": imageTypes[extension] } });
    } catch {
      return missing();
    }
  }
  if (image.audience === null && isLegacyPublicImageUrl(image.url)
    && (/^https?:\/\//i.test(image.url) || (image.url.startsWith("/") && !image.url.startsWith("/api/")))) {
    return NextResponse.redirect(new URL(image.url, request.url), { headers });
  }
  if (image.audience === null && isLegacyPublicImageUrl(image.url) && /^data:image\//i.test(image.url)) {
    const comma = image.url.indexOf(",");
    const contentType = image.url.slice(5, image.url.indexOf(";")).toLowerCase();
    return new NextResponse(Buffer.from(image.url.slice(comma + 1), "base64"), { headers: { ...headers, "Content-Type": contentType } });
  }
  return missing();
}
