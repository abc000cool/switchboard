import { NextResponse } from "next/server";
import { requireOrg } from "@/lib/auth";
import { removeMember, rotateInviteCode } from "@/lib/db";

export const runtime = "nodejs";

/** Owner-only. Owners themselves cannot be removed (db-layer guard too). */
export async function DELETE(req: Request, ctx: { params: Promise<{ userId: string }> }) {
  const auth = await requireOrg();
  if ("error" in auth) return auth.error;
  if (auth.ctx.org.role !== "owner") {
    return NextResponse.json({ error: "owner only" }, { status: 403 });
  }
  const { userId } = await ctx.params;
  const gone = await removeMember(auth.ctx.org.id, userId);
  if (!gone) return NextResponse.json({ error: "no removable member with that id" }, { status: 404 });

  // Deliberate, not a side effect: every member has seen the invite code, so a
  // removal that leaves it valid is theatre — the person walks straight back in.
  // removeMember already killed their runner tokens; this closes the last door.
  // The owner gets the new code back so they can redistribute it.
  const invite_code = await rotateInviteCode(auth.ctx.org.id);
  return NextResponse.json({ ok: true, removed: userId, invite_code });
}
