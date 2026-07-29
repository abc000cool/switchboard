import { NextResponse } from "next/server";
import { requireOrg } from "@/lib/auth";
import { removeMember } from "@/lib/db";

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
  return NextResponse.json({ ok: true, removed: userId });
}
