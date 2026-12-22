// Never-throw model access: every failure (missing key, timeout, transport error, empty or
// malformed response) returns null and records why in `lastFailure`, so callers can skip
// pointless retries and fall back deterministically.
// Degradation is the design: the hub must run correctly with no API key at all.

import { OPENAI_BASE_URL, resolveProvider, type Provider } from './provider.ts'

export type AskFailure = 'no_model' | 'timeout' | 'transport' | 'empty'

/** Why the last ask() returned null; null after a successful call. */
export let lastFailure: AskFailure | null = null

export type AskArgs = {
  prompt: string
  system?: string
  /** Route to the small/cheap model (compaction, handoff packets, context packs). */
  small?: boolean
  maxTokens?: number
}

export type AskFn = (args: AskArgs) => Promise<string | null>
export type AskJsonFn = <T>(args: AskArgs) => Promise<T | null>

let provider: Provider | null = null

function currentProvider(): Provider {
  if (provider === null) provider = resolveProvider(process.env)
  return provider
}

/** Pin the provider (hub start, tests); null re-resolves from process.env on next use. */
export function setProvider(next: Provider | null): void {
  provider = next
}

export const ask: AskFn = async (args) => {
  lastFailure = null
  const p = currentProvider()
  if (p.kind === 'none') {
    lastFailure = 'no_model'
    return null
  }
  try {
    const text = p.kind === 'anthropic' ? await askAnthropic(p, args) : await askOpenAiCompat(p, args)
    if (!text) {
      lastFailure = 'empty'
      return null
    }
    return text
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err)
    // A timeout means the network path is the problem; retrying costs another full
    // timeout, so the taxonomy lets callers go straight to the deterministic floor.
    lastFailure = /timed out|timeout|aborted|ETIMEDOUT|ECONNRESET/i.test(detail) ? 'timeout' : 'transport'
    console.warn(`[switchboard/model] ${lastFailure}, degrading: ${detail}`)
    return null
  }
}

async function askAnthropic(
  p: Extract<Provider, { kind: 'anthropic' }>,
  args: AskArgs,
): Promise<string | undefined> {
  const res = await p.client.messages.create(
    {
      model: args.small ? p.smallModel : p.model,
      max_tokens: args.maxTokens ?? 700,
      ...(args.system ? { system: args.system } : {}),
      messages: [{ role: 'user', content: args.prompt }],
    },
    { timeout: p.timeoutMs },
  )
  const parts: string[] = []
  for (const block of res.content) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n').trim()
}

/**
 * Low temperature: slow-path output lands in agent context and must not wander. OpenAI's
 * own current models refuse a temperature and `max_tokens`, and compatible servers may
 * not know the name that replaced it, so the endpoint decides which form is sent.
 */
export function samplingFor(baseURL: string, maxTokens: number): Record<string, number> {
  return baseURL.replace(/\/+$/, '') === OPENAI_BASE_URL
    ? { max_completion_tokens: maxTokens }
    : { temperature: 0.2, top_p: 0.7, max_tokens: maxTokens }
}

async function askOpenAiCompat(
  p: Extract<Provider, { kind: 'openai_compat' }>,
  args: AskArgs,
): Promise<string | undefined> {
  const res = await p.client.chat.completions.create(
    {
      model: args.small ? p.smallModel : p.model,
      messages: [
        ...(args.system ? [{ role: 'system' as const, content: args.system }] : []),
        { role: 'user' as const, content: args.prompt },
      ],
      ...samplingFor(p.client.baseURL, args.maxTokens ?? 700),
      stream: false,
    },
    { timeout: p.timeoutMs },
  )
  return res.choices[0]?.message?.content?.trim()
}

/** Parse model JSON, tolerating fenced blocks and surrounding prose. Null on failure. */
export function extractJson<T>(text: string): T | null {
  const cleaned = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
    .trim()
  try {
    return JSON.parse(cleaned) as T
  } catch {
    // Models like to wrap JSON in explanation; take the outermost object.
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try {
        return JSON.parse(cleaned.slice(start, end + 1)) as T
      } catch {
        /* fall through */
      }
    }
    return null
  }
}

export const askJson: AskJsonFn = async <T>(args: AskArgs): Promise<T | null> => {
  const text = await ask(args)
  if (!text) return null
  const parsed = extractJson<T>(text)
  if (parsed === null) console.warn('[switchboard/model] response was not JSON, degrading')
  return parsed
}
