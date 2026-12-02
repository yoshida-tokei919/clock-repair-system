import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { applyAutoRouting } from "@/lib/line-auto-classification";
import { autoRoutingRoute } from "../_route";

export const dynamic = "force-dynamic";
export async function POST(request: NextRequest) {
  return autoRoutingRoute(request, async () => applyAutoRouting(prisma, await request.json()));
}
