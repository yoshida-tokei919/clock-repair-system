import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { getAdminApiIdentity } from "@/lib/admin-api-auth";
import { parseManualDate } from "@/lib/repair-manual-status";
import { approveIssuedOptions, currentIssuedOptionPreview, OptionApprovalConflict, OptionApprovalInputError, type Submission } from "@/lib/issued-option-approval";
import { ReopenApprovalError } from "@/lib/repair-reopen-approval";

const parseId = (value: string) => {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw new OptionApprovalInputError("案件IDが不正です。");
  return id;
};

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  if (!await getAdminApiIdentity()) return NextResponse.json({ error: "認証が必要です。" }, { status: 401 });
  try {
    const id = parseId((await params).id);
    const { repair, pdf, sourceHash, current } = await currentIssuedOptionPreview(id);
    if (!repair) return NextResponse.json({ error: "案件が見つかりません。" }, { status: 404 });
    return NextResponse.json({ available: repair.approvalStatus === "pending" && ["承認待ち", "見積中"].includes(repair.status) && !!repair.estimate &&
      !!repair.estimateOptionSet?.isActive && current,
      choices: repair.estimateOptionSet?.choices ?? [], commonLines: repair.estimate?.items ?? [], mode: repair.estimate?.pricingTaxMode, customerType: repair.customer.type,
      pdfFileId: current ? pdf?.id : null, optionSourceHash: current ? sourceHash : null,
      unavailableMessage: repair.estimateOptionSet?.isActive && !current ? "発行済みPDFと現在の見積内容が一致しません。PDFを再発行してから承認してください。" : null });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "読込に失敗しました。" }, { status: 400 });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await getAdminApiIdentity();
  if (!admin) return NextResponse.json({ error: "認証が必要です。" }, { status: 401 });
  try {
    const repairId = parseId((await params).id);
    const body: Submission & { decisionSource?: unknown; approvalAt?: unknown; operatorConfirmed?: unknown } = await request.json();
    if (!body || typeof body !== "object" || Array.isArray(body) || !["line", "other"].includes(body.decisionSource as string) ||
        body.operatorConfirmed !== true || !Number.isSafeInteger(body.pdfFileId) || typeof body.optionSourceHash !== "string" ||
        !Number.isSafeInteger(body.expectedGrossAmount) || (body.expectedGrossAmount as number) < 0) {
      throw new OptionApprovalInputError("顧客の回答元、選択内容、確認を入力してください。");
    }
    const decisionAt = parseManualDate(body.approvalAt, true);
    if (decisionAt.getTime() > Date.now()) throw new OptionApprovalInputError("実際の顧客回答日時を入力してください。");
    const result = await approveIssuedOptions(body, { kind: "admin", repairId, actorId: admin.id, source: body.decisionSource as "line" | "other", decisionAt });
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof OptionApprovalConflict || error instanceof ReopenApprovalError) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof SyntaxError) return NextResponse.json({ error: "回答が不正です。" }, { status: 400 });
    if (error instanceof OptionApprovalInputError) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof Error && /選択|金額|プラン|追加作業|日時/.test(error.message)) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028") return NextResponse.json({ error: "承認処理が時間内に完了しませんでした。" }, { status: 503 });
    console.error("Admin option approval failed", { kind: error instanceof Error ? error.constructor.name : "unknown" });
    return NextResponse.json({ error: "承認を保存できませんでした。" }, { status: 500 });
  }
}
