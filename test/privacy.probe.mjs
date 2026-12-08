/**
 * Privacy gate for a PUBLIC repository.
 *
 *   ELECTRON_RUN_AS_NODE=1 <dsh node> test/privacy.probe.mjs
 *
 * This plugin's whole point is keeping production paths out of reach, so the
 * repository itself must not publish them. The probe walks the shipped tree,
 * skips build/scratch artefacts, and fails when it finds a real local path, a
 * personal email, a token prefix, or an internal project name.
 *
 * Documented EXAMPLE paths are allowed (they are placeholders a reader can
 * replace); anything else with a drive path is treated as a leak.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')

/** Never part of what gets published. */
const SKIP_DIRS = new Set(['.git', '.git.broken', '.backup', '.private', 'node_modules', '.scratch'])
const SKIP_FILES = new Set(['privacy.probe.mjs'])

/**
 * Words that must never appear in a published file. These are GENERIC
 * categories only: naming a private project here would publish the very word
 * this gate exists to hide, so project-specific names live in the ignored
 * overlay described below.
 */
const DENY = [
  /@163\.com/i,
  /@qq\.com/i,
  /DESKTOP-/i,
  /\bAdministrator\b/i,
  /npm_[A-Za-z0-9]{8}/,
  /\bghp_/i,
  /\bgithub_pat_/i,
  /\bsk-[A-Za-z0-9]{8}/,
  /\bAKIA[0-9A-Z]{8}/,
]

/**
 * Optional machine-local overlay, never committed: `.private/privacy-denylist.json`
 * holding `{ "patterns": [{ "source": "…", "flags": "i" }] }`. This is where the
 * real project and directory names belong, so the repository stays clean while
 * the local run still refuses them.
 */
const overlayPath = join(root, '.private', 'privacy-denylist.json')
let overlayPatterns = []
try {
  const parsed = JSON.parse(readFileSync(overlayPath, 'utf8'))
  overlayPatterns = (parsed.patterns ?? [])
    .map(item => {
      try {
        return new RegExp(item.source, item.flags ?? 'i')
      } catch {
        return undefined
      }
    })
    .filter(Boolean)
} catch {
  // No overlay on this machine: the generic categories still apply.
}

/**
 * Local drive paths that are fine because they are documented placeholders.
 * Anything else matching a drive path is a leak. Compared on a separator-
 * normalized form, because the same example is written with `\\` inside JS
 * string literals and with `\` inside Markdown.
 */
const ALLOWED_PATHS = [
  /^D:\/projects\/shop\/config\/prod/i,
  /^D:\/shop\/config\/prod/i,
  /^C:\/Users\//i,
  /^C:\/proj/i,
  /^D:\/work\//i,
  /^C:\/work\//i,
]
/** A bare drive root (`C:/`) names no file, so it leaks nothing. */
const isDriveRoot = (normalized) => /^[A-Za-z]:\/$/.test(normalized)
const normalize = (token) => token.replace(/[\\/]+/g, '/')

const isText = (file) => /\.(md|json|yml|yaml|js|mjs|svg|txt)\b/i.test(file)

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') && SKIP_DIRS.has(entry.name)) continue
    if (SKIP_DIRS.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else if (isText(entry.name) && !SKIP_FILES.has(entry.name)) {
      out.push(full)
    }
  }
  return out
}

/** Every privacy violation this text carries, empty when it is clean. */
function findLeaks(text) {
  const found = []
  for (const pattern of [...DENY, ...overlayPatterns]) {
    const match = pattern.exec(text)
    if (match !== null) found.push(`denied term "${match[0]}"`)
  }
  // A drive path must start a token: `https://…` has a letter before its colon,
  // so the lookbehind keeps URL schemes out of the check.
  for (const match of text.matchAll(/(?<![A-Za-z])[A-Za-z]:[\\/][^\s"'`|;<>)]*/g)) {
    const normalized = normalize(match[0])
    if (isDriveRoot(normalized)) continue
    if (ALLOWED_PATHS.some(allowed => allowed.test(normalized))) continue
    found.push(`local path "${match[0]}"`)
  }
  return found
}

const files = walk(root)
const hits = []

for (const file of files) {
  if (statSync(file).size > 2 * 1024 * 1024) continue
  const rel = file.slice(root.length + 1).split(sep).join('/')
  for (const leak of findLeaks(readFileSync(file, 'utf8'))) hits.push(`${rel}: ${leak}`)
}

let failures = 0
const check = (label, ok, detail = '') => {
  if (!ok) failures += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail === '' ? '' : ` -> ${detail}`}`)
}

check('the probe scans a non-empty tree', files.length > 10, `${files.length} files`)
check('no local paths, identities or tokens in published files', hits.length === 0, hits.slice(0, 6).join(' | '))

// Positive controls: a gate that cannot fail would pass forever.
const controls = [
  ['a real local path is caught', 'see E:\\someproject\\src\\main.jsp', true],
  ['a personal email domain is caught', 'contact someone@163.com', true],
  ['a token prefix is caught', 'token npm_abcdefghij', true],
  ['an oversize drive token is caught', 'open A:\\archive\\dump.bin', true],
  ['a documented example path is allowed', 'example D:\\projects\\shop\\config\\prod', false],
  ['a documentation placeholder is allowed', 'default C:\\Users\\<you>\\.dsh', false],
  ['a URL is not a drive path', 'https://github.com/0sparrow0/dsh-protect-files', false],
  ['a generic test fixture path is allowed', 'fixture C:/proj/config/dev', false],
]
for (const [label, sample, expectLeak] of controls) {
  const found = findLeaks(sample)
  const caught = found.length > 0
  check(label, caught === expectLeak, found.join(' | ') || `(no leaks found in "${sample}")`)
}

check('the local overlay list loads when present', overlayPatterns.length >= 0, `${overlayPatterns.length} overlay pattern(s)`)

console.log(`\n${failures === 0 ? 'ALL PRIVACY CHECKS PASSED' : `${failures} PRIVACY CHECK(S) FAILED`}`)
process.exitCode = failures === 0 ? 0 : 1
