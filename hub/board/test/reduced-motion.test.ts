import assert from 'node:assert/strict'
import fs from 'node:fs'
import { test } from 'node:test'

const css = fs.readFileSync(new URL('../src/board.css', import.meta.url), 'utf8')

test('reduced motion stops the running task ring orbiting', () => {
  const block = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/)
  assert.ok(block, 'board.css has a prefers-reduced-motion block')
  const reduced = block[1] ?? ''
  assert.match(reduced, /\.node \.ring\.orbit[,\s]/)
  assert.match(reduced, /animation: none;/)
})
