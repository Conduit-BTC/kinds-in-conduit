# Nostr kinds in Conduit

A public reference of every Nostr event kind that [core-commerce](https://github.com/Conduit-BTC/core-commerce) reads, writes or references: what each kind is for, which NIP or spec defines it, and where the code lives.

**Page:** https://conduit-btc.github.io/kinds-in-conduit/

## How it stays current

`scripts/scan-kinds.mjs` reads a core-commerce checkout and finds kinds in four ways:

| What it looks for | Example | Shown as |
|---|---|---|
| Names from the kind registry (`EVENT_KINDS` in `packages/core/src/protocol/kernel/kinds.ts`) | `EVENT_KINDS.PRODUCT` | registry |
| Kind numbers written straight into code | `kind: 15`, `kind === 4`, `kinds: [0, 10002]`, `NIP46_EVENT_KIND = 24133` | plain number |
| Addresses (a-tag coordinates) | `"30405:"`, `` `30406:${pubkey}` `` | found in an address |
| nostr-tools kind names | `kinds.BlossomServerList` | library |

It scans `packages`, `apps` and `templates`, and skips tests, comments and text inside strings.

The **Scan core-commerce for Nostr kinds** workflow runs every Monday, and can also be started by hand or by core-commerce (see below). When something changed it opens a pull request that updates `data/kinds.json` and explains the change:

- **New kinds** are added to a "Needs review" group with a name and NIP filled in from `data/nip-reference.json` or nostr-tools.
- **Kinds no longer found** stay on the page, marked "no longer found", until someone deletes the entry.
- **Other changes** are listed too: a kind moving into or out of the registry, main-code paths that no longer exist, and files that started or stopped using a kind.

Merging the pull request redeploys the page.

### Reviewing a scan pull request

For each new kind, edit its entry in `data/kinds.json`:

1. Write `use`, one or two sentences on what core-commerce does with the kind.
2. Check `name` and `nip`.
3. Set `group` to one of the group ids at the top of the file.
4. Add `mainFiles`, the two or three paths a reader should open first. A path ending in `/` links to a folder.
5. Add `readOnly: true` if the code only reads the kind, or `tagOnly: true` if it only appears inside tags or addresses.
6. Delete `needsReview`.

The scanner fills `detected`, `status`, `firstSeen` and `removedOn`. It never changes the fields above.

## Run it locally

Requires Node 20 or later.

```bash
git clone https://github.com/Conduit-BTC/core-commerce ../core-commerce
```

```bash
npm install --prefix .nostr-tools --no-save nostr-tools@2.26.1
```

```bash
node scripts/scan-kinds.mjs --source ../core-commerce --nostr-tools .nostr-tools/node_modules/nostr-tools/lib/esm/kinds.js
```

Add `--dry-run` to print the report without changing `data/kinds.json`. Without `--nostr-tools`, kinds referenced only through nostr-tools names are listed as unmapped.

To view the page, serve the folder (opening `index.html` as a file can't load the data):

```bash
npx serve .
```

Run the scanner's tests with `npm test`.

## Repository settings

- **Pages:** Settings → Pages → Source: **GitHub Actions**.
- **Pull requests from the scan:** Settings → Actions → General → Workflow permissions: allow GitHub Actions to create and approve pull requests. At the organization level this may need an org owner.
- **Optional variables** (Settings → Secrets and variables → Actions → Variables): `SOURCE_REPO` (default `Conduit-BTC/core-commerce`) and `SOURCE_REF` (default `main`).
- **Optional secret:** `SOURCE_REPO_TOKEN`, a read-only token, only if core-commerce becomes private.

### Scanning on every core-commerce push (optional)

Add a workflow to core-commerce that sends a `repository_dispatch` event. It needs a token, saved as a secret there, that can start workflows in this repository:

```yaml
on:
  push:
    branches: [main]
    paths: ["packages/**", "apps/**", "templates/**"]
jobs:
  notify:
    runs-on: ubuntu-latest
    steps:
      - run: >
          curl -sS -X POST
          -H "Authorization: Bearer ${{ secrets.KINDS_DISPATCH_TOKEN }}"
          -H "Accept: application/vnd.github+json"
          https://api.github.com/repos/Conduit-BTC/kinds-in-conduit/dispatches
          -d '{"event_type":"core-commerce-updated"}'
```

## Files

- `index.html` — the page. It loads `data/kinds.json` and has no build step.
- `data/kinds.json` — the inventory: hand-written descriptions plus what the scanner found.
- `data/nip-reference.json` — names and specs for well-known kinds, used to pre-fill new entries.
- `scripts/scan-kinds.mjs` — the scanner. It has no dependencies.
- `.github/workflows/scan.yml` — the weekly scan.
- `.github/workflows/pages.yml` — the GitHub Pages deploy.
