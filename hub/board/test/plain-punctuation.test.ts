import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

const boardDir = path.join(fileURLToPath(new URL('.', import.meta.url)), '..')
const srcDir = path.join(boardDir, 'src')

function walkTs(dir: string): string[] {
  const files: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) files.push(...walkTs(full))
    else if (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx')) files.push(full)
  }
  return files
}

test('hub/board/src strings and index.html contain no em-dash or en-dash characters', () => {
  const offenders: string[] = []
  for (const file of walkTs(srcDir)) {
    const source = fs.readFileSync(file, 'utf8')
    const { code } = transformSync(source, {
      loader: file.endsWith('.tsx') ? 'tsx' : 'ts',
      minifyWhitespace: true,
      charset: 'utf8',
    })
    if (code.includes('\u2014') || code.includes('\u2013')) {
      offenders.push(path.relative(boardDir, file))
    }
  }
  const indexHtml = fs.readFileSync(path.join(boardDir, 'index.html'), 'utf8')
  if (indexHtml.includes('\u2014') || indexHtml.includes('\u2013')) {
    offenders.push('index.html')
  }
  assert.deepEqual(offenders, [], `Found long dash in non-comment code: ${offenders.join(', ')}`)
})
