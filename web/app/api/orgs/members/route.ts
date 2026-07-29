import { NextResponse } from "next/server";
import { requireOrg } from "@/lib/auth";
import { orgMembers } from "@/lib/db";

export const runtime = "nodejs";

export async function GET() {
  const auth = await requireOrg();
  if ("error" in auth) return auth.error;
  return NextResponse.json({ members: await orgMembers(auth.ctx.org.id) });
}
