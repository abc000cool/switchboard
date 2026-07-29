import { NextResponse } from "next/server";
import { requireOrg } from "@/lib/auth";
import { rotateInviteCode } from "@/lib/db";

export const runtime = "nodejs";

/** Owner-only: replace a leaked invite code. Old code dies immediately. */
export async function POST() {
  const auth = await requireOrg();
  if ("error" in auth) return auth.error;
  if (auth.ctx.org.role !== "owner") {
    return NextResponse.json({ error: "owner only" }, { status: 403 });
  }
  const invite_code = await rotateInviteCode(auth.ctx.org.id);
  return NextResponse.json({ invite_code });
}
