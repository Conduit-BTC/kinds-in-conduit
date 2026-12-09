import { test } from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { scan, merge } from "./scan-kinds.mjs"

function fixture(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kinds-"))
  for (const [p, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, p)), { recursive: true })
    fs.writeFileSync(path.join(dir, p), body)
  }
  return dir
}

const REGISTRY = `export const EVENT_KINDS = {
  /** NIP-01: User profile metadata */
  PROFILE: 0,
  /** NIP-99: Marketplace product listing (addressable) */
  PRODUCT: 30402,
  /** NIP-89: Recommended application handlers */
  APPLICATION_RECOMMENDATION: 31989,
} as const`

const opts = { roots: ["packages"], registryName: "EVENT_KINDS", nostrToolsKinds: { BlossomServerList: 10063 } }

test("finds registry names, plain numbers, addresses and nostr-tools names", async () => {
  const source = fixture({
    "packages/core/src/kinds.ts": REGISTRY,
    "packages/core/src/a.ts": `import { EVENT_KINDS } from "./kinds"\nconst f = { kinds: [EVENT_KINDS.PRODUCT] }\nif (e.kind === 22_242) {}\n`,
    "packages/core/src/b.ts": `const a = \`30405:\${pk}:x\`\nconst NIP46_EVENT_KIND = 24133\nconst q = { kinds: [0, 10002] }\n`,
    "packages/core/src/c.ts": `import { kinds } from "nostr-tools"\nexport const K = kinds.BlossomServerList\n`,
    "packages/core/src/d.ts": `// kind: 7 in a comment is ignored\n/* kind === 9 */\nconst url = "https://x.test/kind: 1"\n`,
    "packages/core/tests/e.test.ts": `const x = { kind: 31555 }\n`,
  })
  const r = await scan({ source, ...opts })
  assert.deepEqual(Object.keys(r.kinds).map(Number).sort((a, b) => a - b), [0, 10002, 10063, 22242, 24133, 30402, 30405, 31989])
  assert.equal(r.kinds[30402].registryName, "PRODUCT")
  assert.deepEqual(r.kinds[30402].via, ["registry"])
  assert.deepEqual(r.kinds[30405].via, ["address"])
  assert.deepEqual(r.kinds[10063].libraryNames, ["BlossomServerList"])
  assert.equal(r.kinds[31989].files.length, 0)
  assert.equal(r.kinds[22242].files[0].lines[0], 3)
})

test("merge adds new kinds, flags removed and unused ones, keeps hand-written text", async () => {
  const source = fixture({
    "packages/core/src/kinds.ts": REGISTRY,
    "packages/core/src/a.ts": `const x = { kinds: [EVENT_KINDS.PRODUCT] }\nconst y = { kind: 31555 }\n`,
  })
  const r = await scan({ source, ...opts })
  const data = {
    groups: [{ id: "review" }, { id: "commerce" }],
    kinds: [
      { kind: 30402, group: "commerce", name: "Product listing", nip: "NIP-99", use: "Hand-written.", status: "active",
        detected: { registryName: "PRODUCT", via: ["registry"], libraryNames: [], fileCount: 1, files: [{ path: "packages/core/src/a.ts", lines: [1] }] } },
      { kind: 15, group: "commerce", name: "File message", nip: "NIP-17", use: "Hand-written.", status: "active",
        detected: { registryName: null, via: ["literal"], libraryNames: [], fileCount: 1, files: [{ path: "packages/core/src/old.ts", lines: [3] }] } },
    ],
  }
  const reference = { 31555: { name: "Product review", nip: "Gamma / Open Markets" } }
  const changes = merge(data, r, { source, reference, nostrToolsKinds: {}, today: "2026-01-01" })

  assert.deepEqual(changes.added.map((a) => a.kind).sort((a, b) => a - b), [0, 31555, 31989])
  const review = data.kinds.find((e) => e.kind === 31555)
  assert.equal(review.name, "Product review")
  assert.equal(review.needsReview, true)
  assert.equal(data.kinds.find((e) => e.kind === 31989).status, "unused")
  const removed = data.kinds.find((e) => e.kind === 15)
  assert.equal(removed.status, "removed")
  assert.equal(removed.removedOn, "2026-01-01")
  assert.equal(data.kinds.find((e) => e.kind === 30402).use, "Hand-written.")
  assert.deepEqual(changes.removed.map((r) => r.kind), [15])
})
