import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

const css = fs.readFileSync(new URL('../src/board.css', import.meta.url), 'utf8')

type Rule = { selectors: string[]; body: string }

function matchingBrace(source: string, open: number): number {
  let depth = 0
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++
    if (source[i] === '}' && --depth === 0) return i
  }
  throw new Error('unbalanced braces in board.css')
}

function rules(source: string): Rule[] {
  const found: Rule[] = []
  let i = 0
  while (i < source.length) {
    const open = source.indexOf('{', i)
    if (open === -1) break
    const prelude = source.slice(i, open).trim()
    const close = matchingBrace(source, open)
    const body = source.slice(open + 1, close)
    if (/^@(media|supports)\b/.test(prelude)) found.push(...rules(body))
    else if (prelude && !prelude.startsWith('@')) {
      found.push({
        selectors: prelude.split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
        body,
      })
    }
    i = close + 1
  }
  return found
}

test('reduced motion stops every infinite animation in board.css', () => {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const media = clean.match(/@media\s*\(\s*prefers-reduced-motion:\s*reduce\s*\)\s*\{/)
  assert.ok(media?.index !== undefined, 'board.css has a prefers-reduced-motion block')
  const open = media.index + media[0].length - 1
  const close = matchingBrace(clean, open)
  const reduced = clean.slice(open + 1, close)
  const rest = clean.slice(0, media.index) + clean.slice(close + 1)

  const stopped = new Set(
    rules(reduced)
      .filter((rule) => /(?:^|;)\s*animation\s*:\s*none\b/.test(rule.body))
      .flatMap((rule) => rule.selectors),
  )
  const infinite = rules(rest)
    .filter(
      (rule) =>
        /(?:^|;)\s*animation\s*:[^;]*\binfinite\b/.test(rule.body) ||
        /(?:^|;)\s*animation-iteration-count\s*:[^;]*\binfinite\b/.test(rule.body),
    )
    .flatMap((rule) => rule.selectors)

  assert.ok(infinite.length > 0, 'board.css has infinite animations to check')
  const missing = [...new Set(infinite)].filter((selector) => !stopped.has(selector))
  assert.deepEqual(missing, [], `reduced motion block does not stop: ${missing.join(', ')}`)
})
