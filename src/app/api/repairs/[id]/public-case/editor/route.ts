import { NextResponse } from "next/server";
import { caseId, CaseEditError, parseCaseEdit } from "@/lib/public-case-channels";
import { editCaseChannel, getCaseManagement } from "@/lib/public-case-management";
import { hasPublicCaseAdmin } from "@/lib/public-case-admin";

type Context = { params: Promise<{ id: string }> };
const noStore = { "Cache-Control": "private, no-store" };

async function handle(context: Context, action: (id: number) => Promise<unknown>) {
  if (!await hasPublicCaseAdmin()) return NextResponse.json({ error: "管理者の認証が必要です。" }, { status: 401, headers: noStore });
  const id = Number((await context.params).id);
  if (!caseId(id)) return NextResponse.json({ error: "修理IDが不正です。" }, { status: 400, headers: noStore });
  try {
    return NextResponse.json(await action(id), { headers: noStore });
  } catch (error) {
    if (error instanceof CaseEditError) return NextResponse.json({ error: error.message }, { status: error.status, headers: noStore });
    console.error("PublicCase management request failed");
    return NextResponse.json({ error: "公開事例を処理できませんでした。" }, { status: 500, headers: noStore });
  }
}

export async function GET(_: Request, context: Context) {
  return handle(context, getCaseManagement);
}

export async function PATCH(request: Request, context: Context) {
  return handle(context, async (id) => {
    const reader = request.body?.getReader();
    if (!reader) throw new CaseEditError("入力がありません。");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 256_000) {
        await reader.cancel();
        throw new CaseEditError("入力が大きすぎます。", 413);
      }
      chunks.push(value);
    }
    let body: unknown;
    try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new CaseEditError("入力形式が不正です。"); }
    return editCaseChannel(id, parseCaseEdit(body));
  });
}
