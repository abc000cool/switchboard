// Model-layer provider resolution (ARCHITECTURE §8): Anthropic when ANTHROPIC_API_KEY
// exists, else any OpenAI-compatible endpoint when SWITCHBOARD_OPENAI_API_KEY (or one of
// its older names) exists, else none. Every consumer of the
// model has a deterministic fallback, so 'none' is a fully functional configuration.
//
// maxRetries: 0 is load-bearing: the SDKs default to 2 transport retries, which silently
// turns one timeout into three full timeouts. The slow path knows WHY a call failed
// (lastFailure taxonomy in ask.ts) and owns retry policy; blind transport retries only
// multiply latency.

import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'

export const DEFAULT_TIMEOUT_MS = 20_000
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5'
export const DEFAULT_ANTHROPIC_SMALL_MODEL = 'claude-haiku-4-5-20251001'
export const OPENAI_BASE_URL = 'https://api.openai.com/v1'
/** Defaults for the older names only; see openAiCompat. */
export const DEFAULT_OPENAI_COMPAT_BASE_URL = 'https://integrate.api.nvidia.com/v1'
export const DEFAULT_OPENAI_COMPAT_MODEL = 'meta/llama-3.3-70b-instruct'

export type Provider =
  | { kind: 'anthropic'; client: Anthropic; model: string; smallModel: string; timeoutMs: number }
  | { kind: 'openai_compat'; client: OpenAI; model: string; smallModel: string; timeoutMs: number }
  /** `reason`: a key is configured and something it needs is not. */
  | { kind: 'none'; reason?: string }

type OpenAiCompat = { apiKey: string; baseURL: string; model: string }

/**
 * The OpenAI-compatible endpoint, when a key names one; a string is why the settings do
 * not add up to one. The key's name decides which settings go with it, so a key is never
 * sent to an address that was written for another one: SWITCHBOARD_OPENAI_API_KEY goes to
 * OpenAI unless SWITCHBOARD_OPENAI_BASE_URL says otherwise. HQ_API_KEY and NVIDIA_API_KEY
 * are what these settings were called first; they keep NVIDIA's address and model as
 * their defaults. '' counts as unset, as an empty line in .env is.
 *
 * A SWITCHBOARD_* key has no default model: the endpoint may be anybody's, and a guess
 * that the endpoint does not serve fails on every call instead of once at startup.
 */
function openAiCompat(env: Record<string, string | undefined>): OpenAiCompat | string | null {
  if (env.SWITCHBOARD_OPENAI_API_KEY) {
    if (!env.SWITCHBOARD_OPENAI_MODEL) {
      return 'SWITCHBOARD_OPENAI_API_KEY is set but SWITCHBOARD_OPENAI_MODEL is not, and there is no default model for it'
    }
    return {
      apiKey: env.SWITCHBOARD_OPENAI_API_KEY,
      baseURL: env.SWITCHBOARD_OPENAI_BASE_URL || OPENAI_BASE_URL,
      model: env.SWITCHBOARD_OPENAI_MODEL,
    }
  }
  const apiKey = env.HQ_API_KEY || env.NVIDIA_API_KEY
  if (!apiKey) return null
  return {
    apiKey,
    baseURL: env.SWITCHBOARD_OPENAI_BASE_URL || env.HQ_BASE_URL || DEFAULT_OPENAI_COMPAT_BASE_URL,
    model: env.SWITCHBOARD_OPENAI_MODEL || env.HQ_MODEL || DEFAULT_OPENAI_COMPAT_MODEL,
  }
}

export function resolveProvider(env: Record<string, string | undefined>): Provider {
  const timeoutMs = Number.parseInt(env.SWITCHBOARD_MODEL_TIMEOUT_MS ?? '', 10) || DEFAULT_TIMEOUT_MS

  if (env.ANTHROPIC_API_KEY) {
    return {
      kind: 'anthropic',
      client: new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 0, timeout: timeoutMs }),
      model: env.SWITCHBOARD_MODEL || DEFAULT_ANTHROPIC_MODEL,
      smallModel: env.SWITCHBOARD_MODEL_SMALL || DEFAULT_ANTHROPIC_SMALL_MODEL,
      timeoutMs,
    }
  }

  const compat = openAiCompat(env)
  if (typeof compat === 'string') return { kind: 'none', reason: compat }
  if (compat) {
    return {
      kind: 'openai_compat',
      client: new OpenAI({
        apiKey: compat.apiKey,
        baseURL: compat.baseURL,
        maxRetries: 0,
        timeout: timeoutMs,
      }),
      model: compat.model,
      smallModel: compat.model,
      timeoutMs,
    }
  }

  return { kind: 'none' }
}

/**
 * Whether the resolved provider's key actually works, asked of the API itself with a
 * free models-list call. The banner used to print "model: Anthropic (…)" from config
 * alone, and in a trial the key was dead: every adjudication silently degraded to the
 * deterministic fallback while the startup line claimed a model — the exact
 * states-what-it-has-not-checked defect this codebase keeps paying for. `null` means
 * there is no key to verify (provider 'none').
 */
export async function verifyProvider(
  env: Record<string, string | undefined> = process.env,
  timeoutMs = 5_000,
): Promise<{ ok: boolean; detail: string } | null> {
  const probe = async (url: string, headers: Record<string, string>): Promise<{ ok: boolean; detail: string }> => {
    try {
      const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) })
      if (res.ok) return { ok: true, detail: 'key verified' }
      return {
        ok: false,
        detail: res.status === 401 ? 'the key was refused (401)' : `verification answered ${res.status}`,
      }
    } catch {
      // An unreachable endpoint says nothing about the key; claiming refusal here would
      // be its own unverified statement. The call sites treat it as unverified.
      return { ok: false, detail: 'verification could not reach the API' }
    }
  }
  if (env.ANTHROPIC_API_KEY) {
    return probe('https://api.anthropic.com/v1/models', {
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    })
  }
  const compat = openAiCompat(env)
  if (compat !== null && typeof compat !== 'string') {
    return probe(`${compat.baseURL.replace(/\/$/, '')}/models`, { authorization: `Bearer ${compat.apiKey}` })
  }
  return null
}

/** One-line description of the resolved provider, for the hub's startup banner. */
export function providerLabel(env: Record<string, string | undefined> = process.env): string {
  const p = resolveProvider(env)
  if (p.kind === 'none') return 'none'
  if (p.kind === 'anthropic') return `Anthropic (${p.model}, small ${p.smallModel})`
  return `OpenAI-compatible (${p.model})`
}

/** The startup banner's model line. `envFile` is where the key was loaded from, if a file. */
export function modelBanner(env: Record<string, string | undefined>, envFile: string | null): string {
  const p = resolveProvider(env)
  if (p.kind !== 'none') return `model: ${providerLabel(env)}${envFile ? ` (key from ${envFile})` : ''}`
  const fallbacks = 'adjudication, semantic conflicts and packets use their deterministic fallbacks'
  return p.reason ? `model: none: ${p.reason}; ${fallbacks}` : `model: none — ${fallbacks}`
}
