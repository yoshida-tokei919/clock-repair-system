import { NextResponse } from "next/server";
import { getAdminApiIdentity } from "@/lib/admin-api-auth";
import { prisma } from "@/lib/prisma";
import { deliverSelectedRepairs, parseBulkDeliveryRequest, parseRepairIds, previewBulkDelivery } from "@/lib/repair-bulk-delivery";
import { shipmentTagReleaseFailure } from "@/lib/shipment-tag-release";

export const dynamic = "force-dynamic";

function failure(error: unknown) {
  if (error instanceof SyntaxError) return NextResponse.json({ error: "入力が不正です。" }, { status: 400 });
  const result = shipmentTagReleaseFailure(error);
  if (result.status === 500) console.error("Bulk Repair delivery failed", error);
  return NextResponse.json({ error: result.status === 500 ? "一括納品に失敗しました。" : result.message }, { status: result.status });
}

export async function POST(request: Request) {
  if (!(await getAdminApiIdentity())) return NextResponse.json({ error: "認証が必要です。" }, { status: 401 });
  try {
    return NextResponse.json(await previewBulkDelivery(prisma, parseRepairIds(await request.json())));
  } catch (error) { return failure(error); }
}

export async function PUT(request: Request) {
  const admin = await getAdminApiIdentity();
  if (!admin) return NextResponse.json({ error: "認証が必要です。" }, { status: 401 });
  try {
    return NextResponse.json(await deliverSelectedRepairs(prisma, parseBulkDeliveryRequest(await request.json()), admin.id));
  } catch (error) { return failure(error); }
}
