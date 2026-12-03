import { NextResponse } from "next/server";
import { hasPublicCaseAdmin } from "@/lib/public-case-admin";

export async function PATCH() {
  if (!await hasPublicCaseAdmin()) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  return NextResponse.json({ error: "Open the channel editor to update this case." }, { status: 409 });
}
