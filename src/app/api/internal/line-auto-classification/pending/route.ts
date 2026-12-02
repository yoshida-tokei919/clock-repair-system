import { NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { pendingAutoRouting } from "@/lib/line-auto-classification";
import { autoRoutingRoute } from "../_route";

export const dynamic = "force-dynamic";
export async function GET(request: NextRequest) {
  return autoRoutingRoute(request, () => {
    const params = request.nextUrl.searchParams;
    if ([...params.keys()].some((key) => !["afterId", "messageId", "limit"].includes(key)) ||
        [...params.keys()].some((key) => params.getAll(key).length !== 1)) throw new SyntaxError("Invalid selection");
    const cursor = params.get("afterId");
    const messageId = params.get("messageId");
    const limit = params.get("limit");
    if ((cursor === null) === (messageId === null) ||
        cursor !== null && !/^(0|[1-9]\d*)$/.test(cursor) ||
        messageId !== null && !/^[1-9]\d*$/.test(messageId) ||
        limit !== null && !/^[1-9]\d*$/.test(limit)) throw new SyntaxError("Invalid selection");
    return pendingAutoRouting(prisma, {
      ...(cursor === null ? { messageId: Number(messageId) } : { afterId: Number(cursor) }),
      limit: limit === null ? undefined : Number(limit),
    });
  });
}
