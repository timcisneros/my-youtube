# Presenting-State Unification Plan

Status: implemented with a dedicated presented-quality accessor
Scope: native player engine (DASH/HLS/URL providers) + watch-page quality UI
Author context: follows HLS variant-state unification (single `activeVariant`
pointer). That work unified *storage* of "active" within HLS. This plan unifies
the *meaning* of "active" across providers.

## Problem statement

`getActiveVariantTrack()` reports different things per provider today:

| Provider | Flip point | Meaning |
|----------|-----------|---------|
| DASH     | after transition appends complete (`activeVideo = rep`) | presenting (approx.) |
| HLS      | `_switchVariant` entry | selected |
| URL      | construction / direct switch | selected |

Consequences: during an HLS switch the gear badge shows the target resolution
while lower-quality media is still on screen; during DASH buffer-preserving
switches (`clearBuffer=false`) the label can lag the visible change by seconds.
The original user report ("HD badge while clearly playing lower quality") was
this duality plus storage divergence. The UI now reads buffered rendition
provenance through `getPresentedVariantTrack()` while internal selected state
and the compatibility `getActiveVariantTrack()` API remain unchanged.

## Target semantic contract

Two distinct pieces of state, named explicitly everywhere:

- **selected** — the rendition the switching machinery is targeting or has
  committed to. Drives ABR comparisons, blacklist logic, pending-switch queues.
  Existing pointer(s), unchanged names, unchanged flip points.
- **presented** — the rendition whose media is under the playhead right now.
  Drives everything user-facing.

API surface after the work:

| API                      | Returns     | Notes |
|--------------------------|-------------|-------|
| `getActiveVariantTrack()`| **presented** | UI contract flip; 4 call sites, all UI |
| `getPresentedVariantTrack()` | presented | explicit accessor, added first |
| `getSelectedVariantTrack()`  | selected   | new; replaces ad-hoc reads where needed |
| `getStats().activeVariant`   | **selected** (unchanged) | telemetry + ~30 tests depend |
| `getStats().presentedVariant`| presented  | added in phase 3 |

Key stability decision: `getStats().activeVariant` keeps selected semantics
forever. This confines test churn to UI-window assertions and keeps recovery/
telemetry expectations stable.

### Presentation resolution rule

`presented(t)` := the rendition whose segment timeline contains playhead `t`.

- Providers already track per-rendition segments with `start`/`end`.
- Resolution order: exact containing segment → nearest segment whose
  `start <= t` within one target duration (gap tolerance) → fall back to
  selected when nothing maps (startup before first append).
- Tie-breaks: most recently appended rendition wins (dual-buffer transitions).
- Recompute on: `timeupdate` (tick already runs), append completion, `seeked`,
  and one `requestVideoFrameCallback` nudge after each append commit (rVFC
  plumbing already exists in telemetry paths).
- No hysteresis by default: crossing into old-rendition buffered ranges after a
  seek is a genuine presentation change and reporting it is truthful. If
  perceived flicker becomes an issue, add a configurable 250ms confirm delay —
  explicitly out of scope for v1.

### Edge cases (must be specced in tests)

1. Manual switch with `clearBuffer=false`: new rendition starts at next segment
   boundary → badge flips at that real moment, not at click time.
2. Seek backwards into previously buffered higher/lower rendition → presented
   flips back accordingly.
3. Same-height different-bitrate renditions (fps/codec tiers) → resolved by
   segment ownership, not dimensions. Requires synthetic mock coverage;
   existing fixtures have strictly increasing heights.
4. Startup: presented = null until first append crosses playhead → badge blank,
   matching today's post-unification null behavior.
5. Audio-only and gap-suppressed states → null.
6. Quota/stall recovery rebuilds → flips when rebuilt segments cross playhead.
7. Master-playlist reload mid-playback → presented survives via id-based
   mapping onto recreated variant objects.

## Consumer audit (verified)

- `getActiveVariantTrack()`: 4 external call sites — `views/player/quality-menu.ejs`
  (×2, mirrored into `public/player-page.js`) — badge + label only. All want
  presented.
- `embed-player.js`: zero usages.
- Internal engine reads of `this.activeVariant` / `this.activeVideo`: 61 sites —
  switch machinery, ABR, blacklisting. All want selected. None route through
  the adapter method, so the UI flip cannot affect them (verified).
- `getStats().activeVariant`: telemetry event + browser tests. Stays selected.

## Phases

Each phase gates on: typecheck, lint, knip, parity guard, `test:all`,
full browser suite green twice consecutively, no new single-test flakes on
3× repeat of touched areas.

### Phase 0 — groundwork (≈½ day)

- In-situ test for `_reloadMasterPlaylist` pointer repoint (closes the
  verification gap acknowledged after the storage unification).
- Characterization tests pinning current `getActiveVariantTrack()` flip points
  for all three providers (these will be updated, not deleted, in phase 2).
- Add the consumer-audit note to `views/player/quality-menu.ejs` so future UI
  code knows which accessor to use.
- **Done ahead of this plan**: the `fixtureSameHeight=1` fixture ladder tier
  (v360hi, 640x360 @ 1.4Mbps beside v360's 800k) now covers edge case 3 with
  real media on both DASH and HLS. Its first selection test immediately caught
  a real bug — combined per-item `id || height` resolution let an earlier
  same-height rendition shadow the requested one in both providers'
  `selectVariantTrack`; fixed to two-pass exact-id-first resolution.

### Phase 1 — presented-state plumbing (≈2 days, additive only)

- Per provider: track presented resolution internally; expose
  `getPresentedVariantTrack()` (null-safe, same shape as variant tracks).
- Shared resolver helper (one implementation, three thin adapters) living next
  to the providers; O(window-segments) lookup with last-answer caching keyed by
  (time bucket, append-generation).
- Unit specs per provider covering all seven edge cases above. Edge case 3 uses
  hand-built mocks (fixtures lack same-height renditions).
- `getActiveVariantTrack()` untouched in this phase. Zero behavior change.

### Phase 2 — UI flip (≈½ day + test churn)

- Point all 4 call sites at `getPresentedVariantTrack()`.
- Watch-level tests rewritten around real windows:
  - badge shows OLD height during a forced transition window,
  - flips only when the boundary crosses,
  - portrait shorter-edge rule applies to presented (not selected).
- Fixture need: controllable segment pacing already exists
  (`benchmark-groups` delayed-range pattern used in earlier probes).

### Phase 3 — stats/telemetry (≈½ day)

- Add `presentedVariant` to `getStats()` and the telemetry event payload.
- `activeVariant` stays selected; document both fields in the telemetry schema
  comment block near `player-telemetry.js`.

### Phase 4 — cleanup (≈½ day)

- Deduplicate resolver adapters if the three implementations converged cleanly.
- Re-evaluate pointer encapsulation (private field + accessors) — only if the
  diff is still small once phases 1–3 landed; skip without ceremony otherwise.
- Rewrite the CLAUDE.md "Quality state reporting" bullet to the final contract;
  this plan file moves its status to "implemented".

## Risks & mitigations

| Risk | Mitigation |
|------|------------|
| Badge flicker at buffered-boundary crossings | Truthful by definition; confirm-delay knob designed but deferred |
| Playhead-mapping perf on long VODs | Window-bounded lookup + memoized last answer; segments outside ±buffer goal skipped |
| Test churn beyond estimate | Confined by keeping `stats.activeVariant` = selected; churn lands only in phase-2 window assertions |
| Hidden consumers surface late | Phase-0 audit gate re-run before phase 2 flip |
| Storm-driven switches interacting with resolution | Resolver reads committed segment state only; regroup/recovery flows already serialize appends |

## Explicit non-goals

- Audio rendition and subtitle `.active` models (subtitle flags are part of the
  caption-controller ownership contract).
- Changing switch machinery flip points — selected stays exactly as-is.
- NativeUrlProvider multi-variant progressive UX changes (single-file model;
  presented ≡ selected there by construction).

## Estimate

≈4–5 focused days including test authoring and double-gate verification runs.
