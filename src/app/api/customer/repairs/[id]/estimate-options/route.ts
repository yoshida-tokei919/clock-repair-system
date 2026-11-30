import { NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { approveIssuedOptions, OptionApprovalConflict, OptionApprovalInputError, OptionApprovalNotFound, type Submission } from "@/lib/issued-option-approval";
import { ReopenApprovalError } from "@/lib/repair-reopen-approval";

export const runtime = "nodejs";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const started = Date.now();
  let outcome = "error";
  const token = (await params).id.trim();
  if (!token || token.length > 256) return NextResponse.json({ error: "共有URLが不正です。" }, { status: 404 });
  let body: Submission;
  try { body = await request.json(); }
  catch { return NextResponse.json({ error: "回答が不正です。" }, { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return NextResponse.json({ error: "回答が不正です。" }, { status: 400 });
  if (!Number.isSafeInteger(body.pdfFileId) || typeof body.optionSourceHash !== "string") {
    return NextResponse.json({ error: "見積内容を確認してください。" }, { status: 400 });
  }
  try {
    const result = await approveIssuedOptions(body, { kind: "public", token });
    outcome = result.alreadyApproved ? "already_approved" : "success";
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    if (error instanceof OptionApprovalNotFound) return NextResponse.json({ error: error.message }, { status: 404 });
    if (error instanceof OptionApprovalInputError) return NextResponse.json({ error: error.message }, { status: 400 });
    if (error instanceof ReopenApprovalError || error instanceof OptionApprovalConflict) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof Error && /選択|金額|プラン|追加作業/.test(error.message)) return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2028") {
      console.error("Public estimate option approval transaction expired", { code: error.code });
      return NextResponse.json({ error: "承認処理が時間内に完了しませんでした。時間をおいて再試行してください。" }, { status: 503 });
    }
    console.error("Public estimate option approval failed", { kind: error instanceof Error ? error.constructor.name : "unknown" });
    return NextResponse.json({ error: "承認を保存できませんでした。" }, { status: 500 });
  } finally {
    console.info("public_approval", { route: "estimate-options", elapsedMs: Date.now() - started, outcome });
  }
}
