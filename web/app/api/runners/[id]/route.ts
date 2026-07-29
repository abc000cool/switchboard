import { NextResponse } from "next/server";
import { requireOrg } from "@/lib/auth";
import { deleteRunner } from "@/lib/db";

export const runtime = "nodejs";

/** Revoke a runner token. Any member may revoke — leaks can't wait for owners. */
export async function DELETE(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const auth = await requireOrg();
  if ("error" in auth) return auth.error;
  const { id } = await ctx.params;
  const gone = await deleteRunner(auth.ctx.org.id, id);
  if (!gone) return NextResponse.json({ error: "no such runner" }, { status: 404 });
  return NextResponse.json({ ok: true, revoked: id });
}
