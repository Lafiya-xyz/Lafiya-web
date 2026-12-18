# #1107 — In-context translation tooling with per-string screenshots

## Status

Partially built. The pseudo-loc core (`lib/i18n/pseudo.ts`) is implemented and
ready to be wired into the UI. The Playwright crawler, the CI upload job and
the translation-platform integration remain.

## What is built

- `lib/i18n/pseudo.ts`
  - `isPseudoLocEnabled()` — gated on `LAFIYA_PSEUDO_LOC=1` /
    `NEXT_PUBLIC_PSEUDO_LOC=1`, so production output is unchanged.
  - `pseudoLoc(key, text)` — wraps a string as `⟦key⟧ text ⟦/key⟧`.
  - `parsePseudoLocKey(value)` — recovers the key from a marked string.
  - `pseudoLocExpand(text)` — ~40% length expansion with accents to surface
    layout regressions.
  - `PSEUDO_LOC_ATTR` (`data-i18n-key`) — attribute the crawler selects on.

## Remaining work

### 1. Wire pseudo-loc into the UI (files: `app/(public)/card/[id]/card-content.tsx`, `app/(auth)/profile/page.tsx`, `app/(auth)/profile/*.tsx`)

- Introduce a tiny `t(key, text)` helper that calls `pseudoLoc` when
  `isPseudoLocEnabled()` and returns `text` otherwise.
- Replace hard-coded emergency-card and profile strings with `t("card.<name>", "…")`
  and `t("profile.<name>", "…")`, and stamp `data-i18n-key={key}` on the
  rendered element so the crawler can select it directly.
- Keep keys stable and namespaced (`card.*`, `profile.*`).

### 2. Playwright crawler (new: `e2e/i18n-screenshots.spec.ts`)

- Run with `LAFIYA_PSEUDO_LOC=1` and `NEXT_PUBLIC_PSEUDO_LOC=1`.
- Visit the emergency-card and profile routes using **synthetic personas only**
  (seed fixtures under `e2e/fixtures/`; never real PHI).
- For each `[data-i18n-key]` element, `locator.screenshot()` to
  `i18n-screenshots/<key>.png` and record `{ key, maxLength, glossary, file }`
  in `i18n-screenshots/manifest.json`.
- Assert coverage: ≥90% of `card.*` and `profile.*` keys have a screenshot.

### 3. CI job (`.github/workflows/i18n-screenshots.yml`)

- Trigger on `push` to `main` (so screenshots refresh on merge) and
  `workflow_dispatch`.
- Build with pseudo-loc env, run the crawler, upload the screenshots +
  manifest as an artifact, then POST to the translation platform using a
  secret token (never commit it).
- Fail the job and list keys missing screenshots when coverage drops below 90%.

### Done when

- `npm run test:e2e -- i18n-screenshots` produces a screenshot per key and a
  manifest with key, max length and glossary metadata.
- The CI job uploads artifacts on merge to `main` and reports missing keys.
- No PHI appears in any screenshot (synthetic personas only).
