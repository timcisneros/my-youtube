# Live performance gates

The repository has two complementary live-player checks:

- `pnpm run canary:live:fixture:quality` builds and serves a deterministic,
  wall-clock-driven DASH fixture, then requires 600 seconds of continuous
  playback from real 1920×1080 at 30 fps decoded frames while production chat
  parsing, virtualization, badges, and paid-message rendering remain active. It fails on excessive
  rebuffering, playback drift, retries, long tasks, live latency, a missing
  1080p track, decoded output below 1080p, an unbounded sliding manifest, or
  excessive renderer-heap or whole-Chromium process growth. CI runs this gate on every push and pull
  request.

The whole-browser gate samples Linux proportional set size for every Chromium
renderer, GPU, browser, utility, and zygote process. Chromium's native 1080p
media allocator reaches a repeatable high-water plateau even when the JS heap,
MediaSource ranges, and manifest window are bounded, so early growth remains a
reported diagnostic rather than a leak verdict. The release gate caps total
peak PSS at 1280 MiB and renderer PSS at 768 MiB, limits final-quarter growth to
48 MiB, and requires the final-quarter regression slope to stay below
16 MiB/minute. This catches continued steady-state growth without mistaking a
bounded decoder/MSE allocator warm-up for an application leak.

- `pnpm run canary:live:matrix` targets an active external livestream and
  covers the production extraction, proxy, chat, browser, and network paths.
  Before starting the long soak it runs a short source-qualification gate and
  refuses ended or replay-only videos, a static live manifest, or chat that is
  not advancing. This avoids consuming the full matrix runtime on an invalid
  source and records source failure separately in `summary.json`.
  Its Chromium release cells include native, constrained, slow, and lossy
  profiles plus a deliberate offline interval. The recovery cell must drain
  playback, restore the connection, resume media within 45 seconds, and observe
  live chat advance again. Planned-outage buffering is reported separately so
  only unplanned rebuffering is charged to the ordinary playback budget.
  `summary.json` includes failures and playback, latency, quality, chat, and
  recovery metrics for every profile instead of only linking to child reports.
  Production Chromium cells also enforce whole-browser peak PSS, final renderer
  PSS, and final-quarter growth. The regression-slope gate activates for samples
  of at least 15 minutes, after cold browser/media cache allocation has had time
  to settle; the 30-minute native soak therefore remains the steady-state leak
  verdict while five-minute stress cells retain strict absolute caps.
  Network-profile cells keep ABR enabled with the target height as a ceiling;
  only the dedicated quality cell manually pins the target rendition.
  It remains necessary for end-to-end deployment confidence, but an external
  source cannot be the only 1080p release gate because its availability and
  renditions are outside this repository's control.

For a shorter local fixture check, use:

```sh
LIVE_QUALITY_FIXTURE_DURATION_SECONDS=30 pnpm run canary:live:fixture:quality
```

The standalone external matrix requires `LIVE_CANARY_BASE_URL` and
`LIVE_CANARY_VIDEO_ID`. To add an external 1080p requirement, set
`LIVE_MATRIX_QUALITY_VIDEO_ID` to an owned active livestream and set
`LIVE_MATRIX_REQUIRE_QUALITY=true`. Production runs require an advancing live
chat by default; set `LIVE_MATRIX_REQUIRE_CHAT=false` only when intentionally
testing a stream whose owner disabled chat. For diagnostics only,
`LIVE_MATRIX_SKIP_SOURCE_QUALIFICATION=true` bypasses the preliminary source
gate; release runs should leave qualification enabled.
