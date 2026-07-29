// Context-pack parsing (spec §26). One model call parses a human's freeform onboarding
// text into a structured TeamMemberProfile. STRICTLY non-critical by design: any failure
// — no provider, timeout, malformed JSON, thrown anything — yields the default profile,
// and the profile is upserted either way. The acceptance test for this subsystem is that
// deleting it leaves the hub fully functional.

import type { TeamMemberProfile } from '../types.ts'
import type { SlowPathDeps } from './queue.ts'

export type ContextPackPayload = { humanId: string; name: string; raw: string }

const PARSE_SYSTEM =
  'A team member pasted freeform text about themselves: role, strengths, ownership, preferences. Parse it. ' +
  'Respond with JSON only: {"role":"<short role>","strengths":["<strength>"],"owns":["<area or path this person owns>"]}'

export async function runContextPack(deps: SlowPathDeps, payload: ContextPackPayload): Promise<void> {
  const fallback: TeamMemberProfile = {
    humanId: payload.humanId,
    name: payload.name,
    role: '',
    strengths: [],
    owns: [],
    raw: payload.raw,
  }
  let profile = fallback
  try {
    const parsed = await deps.askJson<{ role?: unknown; strengths?: unknown; owns?: unknown }>({
      system: PARSE_SYSTEM,
      prompt: payload.raw,
    })
    if (parsed && typeof parsed === 'object') {
      profile = {
        ...fallback,
        role: typeof parsed.role === 'string' ? parsed.role : '',
        strengths: stringArray(parsed.strengths),
        owns: stringArray(parsed.owns),
      }
    }
  } catch {
    profile = fallback
  }
  const at = deps.now()
  deps.store.mutate('profile.upsert', { profile }, at)
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}
