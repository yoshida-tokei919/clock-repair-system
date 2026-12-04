import { Prisma } from "@prisma/client";
import { NextResponse } from "next/server";
import { requireAdminApi } from "@/lib/admin-api-auth";
import { changeOrderExclusion, OrderExclusionError, parseOrderExclusion } from "@/lib/order-exclusion";
import { prisma } from "@/lib/prisma";

export async function POST(req: Request) {
  const unauthorized = await requireAdminApi();
  if (unauthorized) return unauthorized;

  try {
    const input = parseOrderExclusion(await req.json());
    await prisma.$transaction(tx => changeOrderExclusion(tx, input), {
      timeout: 20_000,
      isolationLevel: input.action === "restore" ? Prisma.TransactionIsolationLevel.ReadCommitted : undefined,
    });
    return NextResponse.json({ count: input.orders.length });
  } catch (error) {
    if (error instanceof OrderExclusionError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError &&
        (error.code === "P2034" || (error.code === "P2010" &&
          (error.meta?.code === "40001" || error.meta?.code === "40P01")))) {
      return NextResponse.json({ error: "発注または作業予定が変更されました。画面を更新して確認してください。" }, { status: 409 });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "JSONの入力形式が正しくありません。" }, { status: 400 });
    }
    throw error;
  }
}
