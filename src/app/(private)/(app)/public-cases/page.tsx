import Link from "next/link";
import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import { PublicCaseInlineEditor } from "@/components/public-cases/PublicCaseInlineEditor";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { buildCandidateWhere, classifyCandidate, parseCandidateFilters } from "@/lib/public-case-candidates";

export const dynamic = "force-dynamic";
const pageSize = 20;

export default async function PublicCaseCandidatesPage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await getServerSession(authOptions);
  const email = session?.user?.email;
  if (!email) redirect("/login?reauth=1");
  const admin = await prisma.admin.findUnique({ where: { email }, select: { role: true } });
  if (admin?.role !== "admin") redirect("/login?reauth=1");

  const params = await searchParams;
  const filters = parseCandidateFilters(params);
  const published = params.view === "published";
  const where = published ? { publicCases: { some: {
    sourceType: "WEB_APP" as const, OR: [{ b2cPublishStatus: "PUBLISHED" as const }, { b2bPublishStatus: "PUBLISHED" as const }],
  } } } : buildCandidateWhere(filters);
  const [count, partners] = await Promise.all([
    prisma.repair.count({ where }),
    prisma.customer.findMany({ where: { type: "business", isPartner: true },
      select: { id: true, companyName: true, name: true }, orderBy: { id: "asc" } }),
  ]);
  const pages = Math.max(1, Math.ceil(count / pageSize));
  const page = Math.min(filters.page, pages);
  const rows = await prisma.repair.findMany({
    where,
    orderBy: [{ deliveryDateActual: { sort: filters.order, nulls: "last" } }, { id: filters.order }],
    skip: (page - 1) * pageSize,
    take: pageSize,
    select: {
      id: true, inquiryNumber: true, deliveryDateActual: true,
      customer: { select: { type: true } },
      watch: { select: {
        brand: { select: { name: true, nameJp: true } },
        model: { select: { name: true, nameJp: true } },
        modelNameInput: true,
        reference: { select: { name: true } },
        caseReference: { select: { name: true } },
        caliber: { select: { name: true } },
      } },
      movementCaliber: { select: { name: true } },
      baseMovementCaliber: { select: { name: true } },
      repairLineItems: { orderBy: [{ sortOrder: "asc" }, { id: "asc" }], select: {
        lineType: true, itemNameSnapshot: true,
        repairWorkCategory: { select: { repairType: true } },
        repairWorkAction: { select: { name: true } },
        targetPartName: { select: { key: true } },
      } },
      _count: { select: { photos: true } },
      publicCases: { where: { sourceType: "WEB_APP" }, select: { b2cPublishStatus: true, b2bPublishStatus: true }, orderBy: { id: "asc" }, take: 1 },
    },
  });
  const href = (next: Partial<{ page: number; order: string; work: string; customer: string; partner: string }>) => {
    const p = new URLSearchParams();
    const values = { page, view: published ? "published" : "", order: filters.order, work: filters.work.join(","),
      customer: filters.customer.join(","), partner: filters.partnerId?.toString() ?? "", ...next };
    Object.entries(values).forEach(([key, value]) => { if (value) p.set(key, String(value)); });
    return `/public-cases?${p}`;
  };

  return <div className="mx-auto max-w-7xl space-y-5 p-6">
    <nav className="flex gap-4">
      <Link href="/public-cases" aria-current={!published ? "page" : undefined} className="text-blue-700 underline">候補・下書き</Link>
      <Link href="/public-cases?view=published" aria-current={published ? "page" : undefined} className="text-blue-700 underline">公開中の事例</Link>
    </nav>
    {!published && <><div><h1 className="text-2xl font-bold">公開事例の候補</h1>
      <p className="text-sm text-gray-600">納品済み・両チャネル未公開。下書きも含みます。分類が曖昧な案件は確認してください。</p></div>
    <form className="space-y-3 rounded border bg-white p-4" action="/public-cases">
      <div className="flex flex-wrap gap-5">
        <fieldset><legend className="font-semibold">作業</legend><div className="flex gap-3">{[
          ["oh", "OH・ムーブメント交換"], ["battery", "電池交換のみ"], ["limited", "部分修理"],
        ].map(([value, label]) => <label key={value} className="text-sm"><input type="checkbox" name="work" value={value} defaultChecked={filters.work.includes(value as "oh" | "battery" | "limited")} /> {label}</label>)}</div></fieldset>
        <fieldset><legend className="font-semibold">顧客区分</legend><div className="flex gap-3">{[
          ["b2b", "B2B"], ["b2c", "B2C"],
        ].map(([value, label]) => <label key={value} className="text-sm"><input type="checkbox" name="customer" value={value} defaultChecked={filters.customer.includes(value as "b2b" | "b2c")} /> {label}</label>)}</div></fieldset>
      </div>
      <div className="flex flex-wrap items-end gap-4"><label className="text-sm">B2B取引先<br /><select name="partner" aria-describedby="partner-filter-help" defaultValue={filters.partnerId ?? ""} className="rounded border p-2"><option value="">すべて</option>{partners.map(partner => <option key={partner.id} value={partner.id}>{partner.companyName || partner.name}</option>)}</select></label>
        <label className="text-sm">納品日<br /><select name="order" defaultValue={filters.order} className="rounded border p-2"><option value="asc">古い順</option><option value="desc">新しい順</option></select></label>
        <button className="rounded bg-blue-700 px-4 py-2 text-white" type="submit">絞り込む</button></div>
      <p id="partner-filter-help" className="text-sm text-gray-600">取引先の指定はB2Bに適用されます。顧客区分を選ばずに取引先を指定すると、その取引先のB2B案件のみ表示します。</p>
    </form></>}
    {published && <h1 className="text-2xl font-bold">公開中の事例</h1>}
    <p className="text-sm text-gray-600">{count} 件 · {page} / {pages} ページ</p>
    <div className="space-y-3">{rows.map(row => {
      const classification = classifyCandidate(row.repairLineItems);
      const draft = row.publicCases[0];
      const workNames = row.repairLineItems.filter(line => line.lineType === "LABOR").map(line => line.itemNameSnapshot);
      const partNames = row.repairLineItems.filter(line => line.lineType === "PART").map(line => line.itemNameSnapshot);
      return <article key={row.id} className="rounded border bg-white p-4 text-sm">
        <div className="flex flex-wrap items-center gap-3"><Link href={`/repairs/${row.id}`} className="font-semibold text-blue-700 underline">{row.inquiryNumber}</Link><span>{row.customer.type === "business" ? "B2B" : "B2C"}</span>
          <span>納品 {row.deliveryDateActual?.toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo" }) || "日付未記録"}</span>
          <span>{classification.group === "oh" ? "OH・ムーブメント交換" : classification.group === "battery" ? "電池交換のみ" : classification.group === "limited" ? "部分修理" : "未分類"}</span>
          {classification.ambiguous && <span className="text-amber-700">分類要確認</span>}
          </div>
        <p className="mt-2">{row.watch.brand.nameJp || row.watch.brand.name} · {row.watch.model?.nameJp || row.watch.model?.name || row.watch.modelNameInput || "モデル未登録"} · Ref {row.watch.reference?.name || "—"} · Case Ref {row.watch.caseReference?.name || "—"} · Cal {row.movementCaliber?.name || row.baseMovementCaliber?.name || row.watch.caliber?.name || "—"}</p>
        <p className="mt-1">作業: {workNames.join("、") || "—"} · 部品: {partNames.join("、") || "—"}</p>
        <p className="mt-1 text-gray-600">修理写真 {row._count.photos} 件</p>
        <PublicCaseInlineEditor repairId={row.id} initialStatuses={draft && { b2c: draft.b2cPublishStatus, b2b: draft.b2bPublishStatus }} />
      </article>;
    })}</div>
    <div className="flex gap-4">{page > 1 && <Link className="text-blue-700 underline" href={href({ page: page - 1 })}>前へ</Link>}{page < pages && <Link className="text-blue-700 underline" href={href({ page: page + 1 })}>次へ</Link>}</div>
  </div>;
}
