import { NextResponse } from "next/server";
import { requireRunner } from "@/lib/auth";
import { activeProfile, claimNextTask, touchRunner } from "@/lib/db";
import { MIN_RUNNER_PROTOCOL, type NextTaskResponse } from "@/lib/contracts";

export const runtime = "nodejs";

/**
 * Runner poll: atomically claim the oldest queued task for this runner's org.
 * ?workspace=<dir> updates what the dashboard shows the runner working in.
 */
export async function GET(req: Request) {
  const auth = await requireRunner(req);
  if ("error" in auth) return auth.error;
  const { runner } = auth;

  // Missing header = pre-versioning runner = protocol 0.
  const proto = Number(req.headers.get("x-roster-runner-version") ?? "0");
  if (!Number.isFinite(proto) || proto < MIN_RUNNER_PROTOCOL) {
    return NextResponse.json(
      { error: `runner protocol ${proto} is no longer supported — update roster-runner` },
      { status: 426 },
    );
  }

  const workspace = new URL(req.url).searchParams.get("workspace") ?? undefined;
  if (workspace) await touchRunner(runner.id, workspace);

  // claimNextTask already marks the task 'running' in its single UPDATE — a
  // second statement to promote it here could be lost with the instance, leaving
  // the task in a status neither sweeper branch could recover.
  const task = await claimNextTask(runner.org_id, runner.id);
  if (!task) return NextResponse.json({ task: null } satisfies NextTaskResponse);

  const profile = await activeProfile(runner.org_id);

  return NextResponse.json({
    task: {
      id: task.id,
      request: task.request,
      sub_agent: task.sub_agent,
      prompt: task.prompt,
      team: task.team,
      profile,
    },
  } satisfies NextTaskResponse);
}
