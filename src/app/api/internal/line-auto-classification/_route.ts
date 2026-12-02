import { NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { isN8nAuthorized } from "../slack-notifications/_auth";
import { AutoRoutingStaleError } from "@/lib/line-auto-classification";
import { PostIntakeRoutingConflictError, PostIntakeRoutingInputError, PostIntakeRoutingNotFoundError } from "@/lib/post-intake-routing";

export async function autoRoutingRoute(request: NextRequest, action: () => Promise<unknown>) {
  const authorized = isN8nAuthorized(request);
  if (authorized === null) return NextResponse.json({ ok: false, error: "unavailable" }, { status: 503 });
  if (!authorized) return NextResponse.json({ ok: false, error: "unauthorized" }, { status: 401 });
  try {
    return NextResponse.json({ ok: true, ...(await action() as Record<string, unknown>) });
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof PostIntakeRoutingInputError) return NextResponse.json({ ok: false, error: "invalid_input" }, { status: 400 });
    if (error instanceof AutoRoutingStaleError || error instanceof PostIntakeRoutingConflictError || error instanceof PostIntakeRoutingNotFoundError ||
        (error instanceof Prisma.PrismaClientKnownRequestError && ["P2002", "P2034"].includes(error.code))) {
      return NextResponse.json({ ok: false, error: "stale" }, { status: 409 });
    }
    console.error("LINE auto routing internal failure");
    return NextResponse.json({ ok: false, error: "internal_error" }, { status: 500 });
  }
}
