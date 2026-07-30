// Derived contract registry (spec Part III, ARCHITECTURE §1): a lightweight regex scan
// over the repo tree — deliberately no TypeScript compiler. Contracts feed notices and
// routing, not enforcement, so over-approximation (literal-match consumers) is the
// accepted trade: a spurious consumer costs one extra notice, a missed one costs a drift.

import fs from 'node:fs'
import path from 'node:path'
import type { Contract, ContractKind } from '../types.ts'

const CODE_EXTS = ['.ts', '.tsx', '.js', '.jsx', '.mjs']
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build'])
const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
// Exported capitalized functions whose param is one of these are handlers, not components.
const NON_PROP_TYPES = new Set([
  'Request',
  'Response',
  'NextRequest',
  'NextResponse',
  'NextApiRequest',
  'NextApiResponse',
])

const ENV_EXAMPLE = '.env.example'

const NEXT_METHOD_RE = /\bexport\s+(?:async\s+)?(?:function|const|let)\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g
const EXPRESS_ROUTE_RE = /\b(?:app|router)\.(get|post|put|patch|delete|head|options|all)\s*\(\s*(['"`])((?:(?!\2).)+)\2/g
const TYPE_EXPORT_RE = /\bexport\s+(?:declare\s+)?(?:type|interface)\s+([A-Za-z_$][\w$]*)/g
const COMPONENT_RE =
  /\bexport\s+(?:default\s+)?(?:async\s+)?function\s+([A-Z][\w$]*)\s*\(\s*(?:\{[^}]*\}|[A-Za-z_$][\w$]*)\s*:\s*([A-Z][\w$]*)/g
const ENV_RE = /\bprocess\.env(?:\.([A-Za-z_]\w*)|\[\s*(['"])([A-Za-z_]\w*)\2\s*\])/g
const IMPORT_RE = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(?\s*)(['"])(\.[^'"]+)\1/g

export function contractId(kind: ContractKind, name: string): string {
  return `${kind}:${name}`
}

function isCodeFile(p: string): boolean {
  if (!CODE_EXTS.some((e) => p.endsWith(e))) return false
  return !p.split('/').some((seg) => SKIP_DIRS.has(seg))
}

/** URL for a Next.js app-router route file, or null. Route groups `(group)` do not appear in URLs. */
function nextRouteUrl(file: string): string | null {
  const segs = file.split('/')
  const base = segs[segs.length - 1]
  if (!base || !CODE_EXTS.some((e) => base === `route${e}`)) return null
  const appIdx = segs.slice(0, -1).lastIndexOf('app')
  if (appIdx === -1) return null
  const urlSegs = segs.slice(appIdx + 1, -1).filter((s) => !(s.startsWith('(') && s.endsWith(')')))
  return '/' + urlSegs.join('/')
}

function resolveImport(fromFile: string, spec: string, treeSet: Set<string>): string | null {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), spec))
  const candidates = [base]
  const knownExt = CODE_EXTS.find((e) => base.endsWith(e))
  const stem = knownExt ? base.slice(0, -knownExt.length) : base
  for (const e of CODE_EXTS) candidates.push(stem + e)
  for (const e of CODE_EXTS) candidates.push(stem + '/index' + e)
  for (const c of candidates) if (treeSet.has(c)) return c
  return null
}

function resolveImports(fromFile: string, content: string, treeSet: Set<string>): Set<string> {
  const out = new Set<string>()
  for (const m of content.matchAll(IMPORT_RE)) {
    const resolved = resolveImport(fromFile, m[2] as string, treeSet)
    if (resolved) out.add(resolved)
  }
  return out
}

/**
 * Scan the tree and return the derived contract registry. Every contract arrives
 * `implemented` at version 1 with empty parties — reconciliation with in-flight
 * negotiation state is registry.ts's job, not the parser's.
 */
export function parseContracts(repoDir: string, tree: string[]): Contract[] {
  // Sorted copy: ids, consumer lists, and the env "first reader" are then independent
  // of the order the tree walk produced.
  const files = [...tree].sort()
  const treeSet = new Set(files)
  const contents = new Map<string, string>()
  for (const f of files) {
    if (!isCodeFile(f)) continue
    try {
      contents.set(f, fs.readFileSync(path.join(repoDir, f), 'utf8'))
    } catch {
      // Tree entry with no readable file (raced delete): skip, never throw.
    }
  }

  const importsOf = new Map<string, Set<string>>()
  for (const [f, content] of contents) importsOf.set(f, resolveImports(f, content, treeSet))
  const importersOf = (definer: string): string[] => {
    const out: string[] = []
    for (const f of contents.keys()) {
      if (f !== definer && importsOf.get(f)?.has(definer)) out.push(f)
    }
    return out
  }

  const out = new Map<string, Contract>()
  const add = (kind: ContractKind, name: string, definedIn: string, consumedBy: string[]): void => {
    const id = contractId(kind, name)
    if (out.has(id)) return // same name defined twice: first definer in sorted order wins
    out.set(id, {
      id,
      kind,
      name,
      definedIn,
      consumedBy: [...new Set(consumedBy)].filter((c) => c !== definedIn).sort(),
      version: 1,
      lastChangedBy: null,
      lifecycle: 'implemented',
      parties: [],
    })
  }

  // http_route — Next.js app-router files + express-style registrations.
  for (const [f, content] of contents) {
    const routes: { method: string; url: string }[] = []
    const url = nextRouteUrl(f)
    if (url) {
      for (const m of content.matchAll(NEXT_METHOD_RE)) routes.push({ method: m[1] as string, url })
    }
    for (const m of content.matchAll(EXPRESS_ROUTE_RE)) {
      routes.push({ method: (m[1] as string).toUpperCase(), url: m[3] as string })
    }
    for (const r of routes) {
      const consumers = importersOf(f)
      // Dynamic segments never appear literally in callers — fetch(`/api/items/${id}`)
      // does not contain '[id]' — so consumers match on the static prefix before the
      // first '['. Static routes are unchanged (needle === url). The length guard
      // keeps a root-level dynamic route ('/[slug]' → '/') from matching every file;
      // extra matches are spurious consumers, the accepted cheap side of the trade.
      const bracket = r.url.indexOf('[')
      const needle = bracket === -1 ? r.url : r.url.slice(0, bracket)
      if (needle.length > 1) {
        for (const [g, c] of contents) {
          if (g !== f && c.includes(needle)) consumers.push(g)
        }
      }
      add('http_route', `${r.method} ${r.url}`, f, consumers)
    }
  }

  // type — exported type/interface names; consumers are importers of the defining file.
  for (const [f, content] of contents) {
    for (const m of content.matchAll(TYPE_EXPORT_RE)) {
      add('type', m[1] as string, f, importersOf(f))
    }
  }

  // component_prop — exported function components with a named props type; the props
  // type name is the contract name (the shape under negotiation).
  for (const [f, content] of contents) {
    for (const m of content.matchAll(COMPONENT_RE)) {
      const fnName = m[1] as string
      const propsType = m[2] as string
      if (HTTP_METHODS.has(fnName) || NON_PROP_TYPES.has(propsType)) continue
      add('component_prop', propsType, f, importersOf(f))
    }
  }

  // env_var — every process.env read is a CONSUMER; env vars have no defining code file,
  // so definedIn is .env.example when it documents the name, else the first reader
  // (sorted tree order) stands in as definer.
  const envReaders = new Map<string, string[]>()
  for (const [f, content] of contents) {
    for (const m of content.matchAll(ENV_RE)) {
      const name = (m[1] ?? m[3]) as string
      const readers = envReaders.get(name) ?? []
      if (!readers.includes(f)) readers.push(f)
      envReaders.set(name, readers)
    }
  }
  let envExample: string | null = null
  if (treeSet.has(ENV_EXAMPLE)) {
    try {
      envExample = fs.readFileSync(path.join(repoDir, ENV_EXAMPLE), 'utf8')
    } catch {
      envExample = null
    }
  }
  for (const [name, readers] of envReaders) {
    const definer = envExample !== null && envExample.includes(name) ? ENV_EXAMPLE : readers[0]
    if (definer === undefined) continue
    add('env_var', name, definer, readers)
  }

  // A component's props type matches both the component_prop rule and the exported-type
  // rule, which would register one shape as two contracts sharing a name: duplicate
  // proposals and drift notices, an inflated panel, and an ambiguous lookup by name.
  // The more specific kind wins when both name the same definer.
  for (const c of [...out.values()]) {
    if (c.kind !== 'component_prop') continue
    const twin = out.get(contractId('type', c.name))
    if (twin && twin.definedIn === c.definedIn) out.delete(twin.id)
  }

  return [...out.values()].sort((a, b) => a.id.localeCompare(b.id))
}
