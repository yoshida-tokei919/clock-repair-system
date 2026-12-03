import { notFound, redirect } from "next/navigation";
import { PublicCaseInlineEditor } from "@/components/public-cases/PublicCaseInlineEditor";
import { caseId } from "@/lib/public-case-channels";
import { hasPublicCaseAdmin } from "@/lib/public-case-admin";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export default async function PublicCaseEditorPage({ params }: { params: Promise<{ id: string }> }) {
  if (!await hasPublicCaseAdmin()) redirect("/login?reauth=1");
  const id = Number((await params).id);
  if (!caseId(id)) notFound();
  const row = await prisma.publicCase.findFirst({
    where: { id, sourceType: "WEB_APP", repairId: { not: null } },
    select: { repairId: true, b2cPublishStatus: true, b2bPublishStatus: true },
  });
  if (!row?.repairId) notFound();
  return <main className="mx-auto max-w-6xl p-6">
    <h1 className="text-2xl font-bold">公開事例</h1>
    <PublicCaseInlineEditor repairId={row.repairId} initialStatuses={{ b2c: row.b2cPublishStatus, b2b: row.b2bPublishStatus }} />
  </main>;
}
