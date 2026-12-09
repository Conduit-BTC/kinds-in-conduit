#!/usr/bin/env node
// Scans a core-commerce checkout for the Nostr event kinds its code uses and
// merges what it finds into data/kinds.json, the file the page renders.
//
// Usage:
//   node scripts/scan-kinds.mjs --source ../core-commerce \
//     [--nostr-tools path/to/nostr-tools/lib/esm/kinds.js] \
//     [--data data/kinds.json] [--report scan-report.md] [--dry-run]
//
// Hand-written fields in data/kinds.json (name, nip, group, use, mainFiles,
// readOnly, tagOnly, library, related) are never overwritten. The scanner only
// fills the `detected` block, the `status`, and adds entries for new kinds.

import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { pathToFileURL, fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, "..")

// ---------- arguments ----------
function parseArgs(argv) {
  const args = {
    source: null,
    data: path.join(ROOT, "data/kinds.json"),
    reference: path.join(ROOT, "data/nip-reference.json"),
    nostrTools: null,
    report: null,
    dryRun: false,
    roots: ["packages", "apps", "templates"],
    registryName: "EVENT_KINDS",
    repo: process.env.SOURCE_REPO || "conduit-BTC/core-commerce",
  }
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === "--source") args.source = next()
    else if (a === "--data") args.data = next()
    else if (a === "--reference") args.reference = next()
    else if (a === "--nostr-tools") args.nostrTools = next()
    else if (a === "--report") args.report = next()
    else if (a === "--roots") args.roots = next().split(",")
    else if (a === "--registry-name") args.registryName = next()
    else if (a === "--repo") args.repo = next()
    else if (a === "--dry-run") args.dryRun = true
    else throw new Error(`Unknown argument: ${a}`)
  }
  if (!args.source) throw new Error("--source <path to core-commerce checkout> is required")
  args.source = path.resolve(args.source)
  return args
}

// ---------- file walking ----------
const CODE_EXT = /\.(ts|tsx|js|jsx|mjs|cjs)$/
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "coverage", ".turbo", ".vite", "public"])
const isTestPath = (p) =>
  /(^|\/)(tests?|__tests__|__mocks__|e2e|fixtures?|test-support)\//.test(p) ||
  /\.(test|spec|stories)\.[cm]?[jt]sx?$/.test(p) ||
  /\.d\.ts$/.test(p)

function walk(dir, base, out) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    if (e.name.startsWith(".")) continue
    const full = path.join(dir, e.name)
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(full, base, out)
    } else if (CODE_EXT.test(e.name)) {
      const rel = path.relative(base, full).split(path.sep).join("/")
      if (!isTestPath(rel)) out.push(rel)
    }
  }
  return out
}

// Blank out comments but keep newlines, so line numbers stay right.
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\"'`\w])\/\/[^\n]*/g, (m, p1) => p1 + " ".repeat(m.length - p1.length))
}

// Blank out the text inside '...' and "..." strings (same length, same lines),
// so a URL or message text that happens to read "kind: 1" is not counted.
const blankStrings = (src) =>
  src.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, (m) => m[0] + " ".repeat(m.length - 2) + m[0])

const lineAt = (src, index) => {
  let n = 1
  for (let i = 0; i < index; i++) if (src.charCodeAt(i) === 10) n++
  return n
}
const toKind = (raw) => {
  const n = Number(String(raw).replace(/_/g, ""))
  return Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null
}
const numbersIn = (text) =>
  [...text.matchAll(/(?<![\w.])(\d[\d_]*)(?![\w.])/g)].map((m) => toKind(m[1])).filter((n) => n !== null)

// ---------- registry ----------
function findRegistry(source, files, registryName) {
  const decl = new RegExp(`export\\s+const\\s+${registryName}\\s*=\\s*\\{([\\s\\S]*?)\\}\\s*(?:as\\s+const)?`)
  for (const rel of files) {
    const src = fs.readFileSync(path.join(source, rel), "utf8")
    const m = src.match(decl)
    if (!m) continue
    const entries = {}
    const re = /(?:\/\*\*\s*([\s\S]*?)\s*\*\/\s*)?([A-Z_][A-Z0-9_]*)\s*:\s*([\d_]+)/g
    for (const e of m[1].matchAll(re)) {
      const kind = toKind(e[3])
      if (kind === null) continue
      const doc = (e[1] || "").replace(/^\s*\*\s?/gm, "").replace(/\s+/g, " ").trim()
      entries[e[2]] = { kind, doc }
    }
    return { file: rel, entries }
  }
  return null
}

// ---------- nostr-tools kind names ----------
async function loadNostrToolsKinds(p) {
  if (!p) return null
  try {
    const mod = await import(pathToFileURL(path.resolve(p)).href)
    const map = {}
    for (const [name, value] of Object.entries(mod)) if (typeof value === "number") map[name] = value
    return Object.keys(map).length ? map : null
  } catch (err) {
    console.warn(`Could not load nostr-tools kinds from ${p}: ${err.message}`)
    return null
  }
}

// ---------- scan ----------
export async function scan({ source, roots, registryName, nostrToolsKinds }) {
  const files = roots.flatMap((r) => walk(path.join(source, r), source, []))
  const registry = findRegistry(source, files, registryName)
  const byName = registry ? registry.entries : {}
  const found = new Map() // kind -> { via:Set, files: Map(path -> Set(lines)), libraryNames:Set }
  const unmappedLibraryNames = new Set()

  const hit = (kind, via, file, line, extra) => {
    if (kind === null || kind === undefined) return
    if (!found.has(kind)) found.set(kind, { via: new Set(), files: new Map(), libraryNames: new Set() })
    const f = found.get(kind)
    f.via.add(via)
    if (!f.files.has(file)) f.files.set(file, new Set())
    f.files.get(file).add(line)
    if (extra) f.libraryNames.add(extra)
  }

  const registryRef = new RegExp(`\\b${registryName}\\.([A-Z_][A-Z0-9_]*)\\b`, "g")
  const patterns = [
    // kind: 15   kind === 4   kind !== 1_059
    { re: /\bkind\s*(?:===|!==|==|!=|:)\s*(\d[\d_]*)\b/g, many: false },
    // kinds: [30402, 5]
    { re: /\bkinds\s*:\s*\[([^\]]*)\]/g, many: true },
    // supportedKinds: [..., 23194]
    { re: /\bsupportedKinds\s*:\s*\[([^\]]*)\]/g, many: true },
    // const NIP46_EVENT_KIND = 24133
    { re: /\b[A-Za-z0-9_]*KIND[A-Za-z0-9_]*\s*(?::\s*[\w.]+\s*)?=\s*(\d[\d_]*)\b/g, many: false },
  ]
  // "30405:" or `30406:${pubkey}` — an address (a-tag coordinate) for a kind
  const coordinate = /["'`](\d{4,5}):(?=\$\{|[0-9a-f]{64}|["'`])/g

  for (const rel of files) {
    if (registry && rel === registry.file) continue
    const raw = fs.readFileSync(path.join(source, rel), "utf8")
    const withStrings = stripComments(raw)
    const src = blankStrings(withStrings)

    for (const m of src.matchAll(registryRef)) {
      const entry = byName[m[1]]
      if (entry) hit(entry.kind, "registry", rel, lineAt(src, m.index))
    }
    for (const { re, many } of patterns) {
      for (const m of src.matchAll(re)) {
        const line = lineAt(src, m.index)
        if (many) for (const k of numbersIn(m[1])) hit(k, "literal", rel, line)
        else hit(toKind(m[1]), "literal", rel, line)
      }
    }
    for (const m of withStrings.matchAll(coordinate)) hit(toKind(m[1]), "address", rel, lineAt(src, m.index))

    // nostr-tools: import { kinds } from "nostr-tools" -> kinds.GiftWrap
    const importsKindsNs = /import\s*\{[^}]*\bkinds\b[^}]*\}\s*from\s*["']nostr-tools["']/.test(withStrings) ||
      /import\s+\*\s+as\s+kinds\s+from\s*["']nostr-tools\/kinds["']/.test(withStrings)
    if (importsKindsNs) {
      for (const m of src.matchAll(/\bkinds\.([A-Z][A-Za-z0-9]*)\b/g)) {
        const k = nostrToolsKinds?.[m[1]]
        if (k === undefined) unmappedLibraryNames.add(`${m[1]} (${rel})`)
        else hit(k, "library", rel, lineAt(src, m.index), m[1])
      }
    }
    // import { GiftWrap, Seal } from "nostr-tools/kinds"
    for (const m of withStrings.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']nostr-tools\/kinds["']/g)) {
      for (const part of m[1].split(",")) {
        const name = part.trim().split(/\s+as\s+/)[0].trim()
        if (!/^[A-Z]/.test(name)) continue
        const k = nostrToolsKinds?.[name]
        if (k === undefined) unmappedLibraryNames.add(`${name} (${rel})`)
        else hit(k, "library", rel, lineAt(src, m.index), name)
      }
    }
  }

  const registryByKind = {}
  for (const [name, { kind, doc }] of Object.entries(byName)) registryByKind[kind] = { name, doc }

  const kinds = {}
  const all = new Set([...found.keys(), ...Object.keys(registryByKind).map(Number)])
  for (const kind of [...all].sort((a, b) => a - b)) {
    const f = found.get(kind)
    kinds[kind] = {
      registryName: registryByKind[kind]?.name ?? null,
      registryDoc: registryByKind[kind]?.doc ?? null,
      via: f ? [...f.via].sort() : [],
      libraryNames: f ? [...f.libraryNames].sort() : [],
      files: f
        ? [...f.files.entries()]
            .map(([p, lines]) => ({ path: p, lines: [...lines].sort((a, b) => a - b) }))
            .sort((a, b) => a.path.localeCompare(b.path))
        : [],
    }
  }
  return { registryFile: registry?.file ?? null, fileCount: files.length, kinds, unmappedLibraryNames: [...unmappedLibraryNames].sort() }
}

// ---------- merge ----------
const splitCamel = (s) =>
  s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().replace(/^./, (c) => c.toUpperCase())
const nipFromDoc = (doc) => doc?.match(/\b(NIP-\d+[A-Z]?|BUD-\d+)\b/)?.[1] ?? null
const nameFromDoc = (doc) => doc?.replace(/^(NIP-\d+[A-Z]?|BUD-\d+)\s*:\s*/, "").replace(/\s*\(.*\)\s*$/, "").trim() || null

function statusOf(det) {
  if (!det) return "removed"
  if (det.files.length === 0) return det.registryName ? "unused" : "removed"
  return "active"
}
const sameJSON = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function merge(data, result, { source, reference, nostrToolsKinds, today }) {
  const changes = { added: [], removed: [], status: [], via: [], files: [], missingPaths: [], initialized: [] }
  const ntByKind = {}
  for (const [name, k] of Object.entries(nostrToolsKinds || {})) ntByKind[k] ??= name

  const claimed = new Map() // kind -> entry
  for (const e of data.kinds) {
    claimed.set(e.kind, e)
    for (const r of e.related || []) if (!claimed.has(r)) claimed.set(r, e)
  }

  for (const e of data.kinds) {
    const det = result.kinds[e.kind] ?? null
    const prev = e.detected ?? null
    const next = det
      ? { registryName: det.registryName, via: det.via, libraryNames: det.libraryNames, fileCount: det.files.length, files: det.files }
      : { registryName: null, via: [], libraryNames: [], fileCount: 0, files: [] }
    const nextStatus = statusOf(det)
    if (!prev) changes.initialized.push(e.kind)

    if (prev) {
      if (!sameJSON(prev.via, next.via) || prev.registryName !== next.registryName)
        changes.via.push({ kind: e.kind, name: e.name, from: describeVia(prev), to: describeVia(next) })
      const before = new Set(prev.files.map((f) => f.path))
      const after = new Set(next.files.map((f) => f.path))
      const gained = [...after].filter((p) => !before.has(p))
      const lost = [...before].filter((p) => !after.has(p))
      if (gained.length || lost.length) changes.files.push({ kind: e.kind, name: e.name, gained, lost })
    }
    if (e.status && e.status !== nextStatus) {
      if (nextStatus === "removed") changes.removed.push({ kind: e.kind, name: e.name })
      else changes.status.push({ kind: e.kind, name: e.name, from: e.status, to: nextStatus })
    }
    if (nextStatus === "removed" && e.status !== "removed") e.removedOn = today
    if (nextStatus !== "removed") delete e.removedOn
    e.status = nextStatus
    e.detected = next

    for (const p of e.mainFiles || []) {
      const clean = p.replace(/\/\*$/, "").replace(/\/$/, "")
      if (!fs.existsSync(path.join(source, clean))) changes.missingPaths.push({ kind: e.kind, path: p })
    }
  }

  for (const [k, det] of Object.entries(result.kinds)) {
    const kind = Number(k)
    if (claimed.has(kind) || det.files.length === 0 && !det.registryName) continue
    const ref = reference[kind] || {}
    const ntName = det.libraryNames[0] || ntByKind[kind]
    const entry = {
      kind,
      name: nameFromDoc(det.registryDoc) || ref.name || (ntName ? splitCamel(ntName) : `Kind ${kind}`),
      nip: nipFromDoc(det.registryDoc) || ref.nip || "unknown",
      group: "review",
      use: "",
      needsReview: true,
      firstSeen: today,
      status: statusOf(det),
      detected: { registryName: det.registryName, via: det.via, libraryNames: det.libraryNames, fileCount: det.files.length, files: det.files },
    }
    data.kinds.push(entry)
    changes.added.push({ kind, name: entry.name, nip: entry.nip, via: describeVia(entry.detected), files: det.files.map((f) => f.path) })
  }

  data.kinds.sort((a, b) => groupIndex(data, a.group) - groupIndex(data, b.group) || (a.order ?? 999) - (b.order ?? 999) || a.kind - b.kind)
  return changes
}
const groupIndex = (data, g) => {
  const i = data.groups.findIndex((x) => x.id === g)
  return i === -1 ? -1 : i
}
function describeVia(d) {
  const parts = []
  if (d.registryName) parts.push(`registry (${d.registryName})`)
  for (const v of d.via) if (v !== "registry") parts.push(v === "literal" ? "plain number" : v)
  if (!d.fileCount) parts.push("no code references")
  return parts.join(", ") || "not found"
}

// ---------- report ----------
function renderReport(changes, meta) {
  const out = []
  const short = meta.commit.slice(0, 7)
  out.push(`Scanned [${meta.repo}@${short}](https://github.com/${meta.repo}/commit/${meta.commit}) (${meta.commitDate}) on ${meta.scannedAt}.`, "")
  if (changes.added.length) {
    out.push("### New kinds", "", "These need a description, a group and a list of main files in `data/kinds.json` before merging. Remove `needsReview` once done.", "")
    for (const a of changes.added) out.push(`- **${a.kind}** ${a.name} (${a.nip}) — found as ${a.via} in ${a.files.map((f) => `\`${f}\``).join(", ") || "the registry only"}`)
    out.push("")
  }
  if (changes.removed.length) {
    out.push("### Kinds no longer found", "", "The scanner found no code using these. They stay on the page marked as removed until someone deletes the entry.", "")
    for (const r of changes.removed) out.push(`- **${r.kind}** ${r.name}`)
    out.push("")
  }
  if (changes.status.length) {
    out.push("### Status changes", "")
    for (const s of changes.status) out.push(`- **${s.kind}** ${s.name}: ${s.from} → ${s.to}`)
    out.push("")
  }
  if (changes.via.length) {
    out.push("### How the code refers to a kind changed", "")
    for (const v of changes.via) out.push(`- **${v.kind}** ${v.name}: ${v.from} → ${v.to}`)
    out.push("")
  }
  if (changes.missingPaths.length) {
    out.push("### Main-code paths that no longer exist", "", "Update `mainFiles` for these entries.", "")
    for (const m of changes.missingPaths) out.push(`- **${m.kind}** \`${m.path}\``)
    out.push("")
  }
  if (changes.files.length) {
    out.push("<details><summary>Files that started or stopped using a kind</summary>", "")
    for (const f of changes.files) {
      out.push(`- **${f.kind}** ${f.name}`)
      for (const p of f.gained) out.push(`  - added: \`${p}\``)
      for (const p of f.lost) out.push(`  - removed: \`${p}\``)
    }
    out.push("", "</details>", "")
  }
  if (meta.unmappedLibraryNames.length) {
    out.push("### nostr-tools kind names the scanner could not map", "")
    for (const n of meta.unmappedLibraryNames) out.push(`- ${n}`)
    out.push("")
  }
  return out.join("\n")
}

// ---------- main ----------
function git(source, ...a) {
  try {
    return execFileSync("git", ["-C", source, ...a], { encoding: "utf8" }).trim()
  } catch {
    return ""
  }
}

async function main() {
  const args = parseArgs(process.argv)
  const nostrToolsKinds = await loadNostrToolsKinds(args.nostrTools)
  const reference = JSON.parse(fs.readFileSync(args.reference, "utf8")).kinds
  const data = JSON.parse(fs.readFileSync(args.data, "utf8"))
  const result = await scan({ source: args.source, roots: args.roots, registryName: args.registryName, nostrToolsKinds })
  if (!result.registryFile) console.warn(`No ${args.registryName} registry found; only plain numbers and nostr-tools names were scanned.`)

  const today = new Date().toISOString().slice(0, 10)
  const changes = merge(data, result, { source: args.source, reference, nostrToolsKinds, today })
  const kindChanges = changes.added.length + changes.removed.length + changes.status.length + changes.via.length + changes.missingPaths.length
  const changed = kindChanges + changes.files.length + changes.initialized.length > 0

  const meta = {
    repo: args.repo,
    commit: git(args.source, "rev-parse", "HEAD") || "unknown",
    commitDate: git(args.source, "log", "-1", "--format=%cs") || "unknown",
    scannedAt: today,
    registryFile: result.registryFile,
    filesScanned: result.fileCount,
    unmappedLibraryNames: result.unmappedLibraryNames,
  }
  // Only move the "checked against" commit when something changed, so a quiet
  // week does not produce a pull request.
  if (changed || !data.source) data.source = { repo: meta.repo, commit: meta.commit, commitDate: meta.commitDate, scannedAt: meta.scannedAt, registryFile: meta.registryFile, filesScanned: meta.filesScanned }

  const report = changed ? renderReport(changes, meta) : `No changes. ${meta.repo}@${meta.commit.slice(0, 7)} uses the same kinds as the page.`
  console.log(report)
  console.log(`\nScanned ${meta.filesScanned} files; ${Object.keys(result.kinds).length} kinds found.`)

  if (!args.dryRun && changed) fs.writeFileSync(args.data, JSON.stringify(data, null, 2) + "\n")
  if (args.report) fs.writeFileSync(args.report, report + "\n")
  if (process.env.GITHUB_OUTPUT) {
    fs.appendFileSync(
      process.env.GITHUB_OUTPUT,
      `changed=${changed}\nnew_kinds=${changes.added.map((a) => a.kind).join(",")}\nshort_sha=${meta.commit.slice(0, 7)}\n`
    )
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err.message)
    process.exit(1)
  })
}
