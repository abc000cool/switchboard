// Model-layer provider resolution (ARCHITECTURE §8, locked decision): Anthropic when
// ANTHROPIC_API_KEY exists, else an OpenAI-compatible endpoint (v1's NVIDIA NIM defaults)
// when HQ_API_KEY/NVIDIA_API_KEY exists, else none — and every consumer of the model has
// a deterministic fallback, so 'none' is a fully functional configuration.
//
// maxRetries: 0 is load-bearing (ported from the retired v1 web/lib/hq/model.ts, now in
// git history only): the SDKs default to
// 2 transport retries, which silently turns one timeout into three full timeouts. The
// slow path knows WHY a call failed (lastFailure taxonomy in ask.ts) and owns retry
// policy; blind transport retries only multiply latency.

import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'

export const DEFAULT_TIMEOUT_MS = 20_000
export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5'
export const DEFAULT_ANTHROPIC_SMALL_MODEL = 'claude-haiku-4-5-20251001'
export const DEFAULT_OPENAI_COMPAT_BASE_URL = 'https://integrate.api.nvidia.com/v1'
export const DEFAULT_OPENAI_COMPAT_MODEL = 'meta/llama-3.3-70b-instruct'

export type Provider =
  | { kind: 'anthropic'; client: Anthropic; model: string; smallModel: string; timeoutMs: number }
  | { kind: 'openai_compat'; client: OpenAI; model: string; smallModel: string; timeoutMs: number }
  | { kind: 'none' }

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

  const compatKey = env.HQ_API_KEY || env.NVIDIA_API_KEY
  if (compatKey) {
    const model = env.HQ_MODEL || DEFAULT_OPENAI_COMPAT_MODEL
    return {
      kind: 'openai_compat',
      client: new OpenAI({
        apiKey: compatKey,
        baseURL: env.HQ_BASE_URL || DEFAULT_OPENAI_COMPAT_BASE_URL,
        maxRetries: 0,
        timeout: timeoutMs,
      }),
      model,
      smallModel: model,
      timeoutMs,
    }
  }

  return { kind: 'none' }
}

/** One-line description of the resolved provider, for the hub's startup banner. */
export function providerLabel(env: Record<string, string | undefined> = process.env): string {
  const p = resolveProvider(env)
  if (p.kind === 'none') return 'none'
  if (p.kind === 'anthropic') return `Anthropic (${p.model}, small ${p.smallModel})`
  return `OpenAI-compatible (${p.model})`
}
