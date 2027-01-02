# Self-Hosted YouTube

> **Language note:** the application combines a TypeScript server and worker
> layer with a substantial framework-free JavaScript playback engine in
> `public/`. GitHub's language card reflects the byte size of that browser
> engine; both parts are first-party source.

A private, chronological subscription frontend whose server proxies streams,
thumbnails, and metadata so the browser never contacts Google directly. Its
subscription/activity architecture does not use the Google Data API, OAuth,
WebSub, API keys, or a linked Google account.

[Portfolio case study](https://timcis.com/projects/my-youtube)

![Video playback through the self-hosted proxy](docs/images/watch-view.png)

## Engineering goals

- Keep the browser-side privacy boundary explicit.
- Make every dependency beyond Node optional and swappable.
- Degrade to a useful single-process application when queue
  infrastructure is unavailable.
- Test ingestion, playback, resilience, and deployment behavior independently.

## Architecture

The TypeScript/Express server owns subscription ingestion, extraction, media
proxying, caching, authentication, and playback metadata. Shaka Player handles
DASH playback in the browser.

Subscription discovery is stored as a provider-neutral, typed activity log.
Public feeds supply videos and shorts; bounded public-page adapters reconcile
live/premiere state, posts, uploaded playlists, and channel metadata. Today and
Explore consume the playable projection, while Activity exposes the complete
public activity stream. An active page request starts stale reconciliation and
the server publishes an internal event when durable data changes, so clients
update without manual refreshes or recurring discovery polling.

The same codebase supports:

- SQLite or PostgreSQL.
- Bounded local or shared-POSIX download storage.
- In-process extraction or Redis/BullMQ workers.
- A single process, or clustered web/extraction workers on one storage domain.
- Direct serving or Docker/Nginx/Varnish deployment.

## Accounts and private libraries

Create an account at `/auth/register` and keep the one-time recovery code
somewhere private. Use `/auth/recover` if you lose your password. In **Account**
you can change your username or password, replace a recovery code, sign out
other sessions, or delete your account. Each change signs out other sessions.
Sign-out also requests removal of offline data from the current browser.

**Continue as guest** starts a separate library. To keep a guest library,
choose **Guest account → Create an account** before signing out or losing the
session cookie. Import a CSV or OPML file under **Subscriptions**. YouTube
cookie operations remain restricted to verified operators. The optional
Cloudflare Access profile continues to use the identity from Access.

Production sign-in requires HTTPS. Configure `PUBLIC_BASE_URL` to match the
HTTPS origin and set the trusted proxy hop count to match the deployment.
See the [production guide](deploy/DEPLOY.md#account-upgrade) for existing libraries.

## Run locally

Requirements: a current Node.js release with Corepack, `yt-dlp`, and `ffmpeg`.

```sh
cp .env.example .env
corepack enable
pnpm install --frozen-lockfile
pnpm run dev
```

The optional PostgreSQL, Redis, and worker settings are documented in
[`deploy/DEPLOY.md`](deploy/DEPLOY.md) and the compose files.
Production releases use commit-tagged blue/green application slots, expand/contract
migration gates, candidate readiness checks, and atomic gateway rollback. Runtime
assets come from the active application slot, so a document cannot receive a
different player generation from the edge.

### Public link previews

Discord cannot crawl `localhost` or private-network addresses. Put the app
behind a public HTTPS reverse proxy and set `PUBLIC_BASE_URL` to that origin.
Shared watch pages advertise a range-capable H.264/AAC MP4 served entirely
through this proxy; a scoped, expiring capability authorizes only that media
resource. Videos without a compatible progressive MP4, including some live
streams, retain the poster/link fallback.

### SponsorBlock

SponsorBlock support is built into the custom player; installing the browser
extension is not required. The server requests community segments through
SponsorBlock's k-anonymous hash-prefix API, filters the response to the exact
video locally, and gives the browser only the matching segments. Player
settings can skip paid sponsors, skip all marked categories, or disable the
feature. Timeline markers and an Undo action remain inside the first-party
player UI.

Segment data is provided by [SponsorBlock](https://sponsor.ajay.app/) under its
[database/API license](https://github.com/ajayyy/SponsorBlock/wiki/Database-and-API-License).

### Playback startup

The single-process player can start a video on demand once the server
validates a compatible audio and video pair. Additional validated resolutions
join the quality menu without restarting playback. The server ties each update
to the manifest that requested it. Multiple web workers or a shared Redis
cache use the complete manifest to keep publication consistent.

To measure the two-second target, use the private `/metrics` endpoint.
Divide the increase in `player_tap_to_first_frame_ms_bucket{le="2000"}` by
the increase in `player_tap_to_first_frame_ms_count` over the same interval,
grouping both by `preparation`. A prepared tap found a valid manifest at
watch entry. An in-progress lookup counts as unprepared. The metric covers
same-tab selections that reached a moving frame. Check startup timeouts and
fatal errors in `player_events_total` alongside it.

On an idle single-worker server, Today and Explore can begin ranking the
first four displayed cards while the server renders the feed. This uses
the same interruptible slot and quotas as the browser. A document request
must be a direct or same-origin navigation without a prefetch, Save-Data
or slow-network signal. In-app navigation also checks visibility and
connectivity. Once a list renders, the browser can rank up to eight
nearby videos. Resume progress, channel preferences and recent viewing
guide the choice without reordering the list. A press can replace a guess
from the same session when capacity permits. Preparation uses the existing
speculative quota and respects Data Saver, network speed and server pressure.
On a stationary phone feed the app can rank the remaining nearby cards
once more, after six seconds or the server cooldown, whichever is later.
It skips ready cards when another eligible choice still needs work.
Returning to a visible phone feed starts a fresh ranking. No prediction can
guarantee advance notice of a tap. Starts that join pending work still
count as unprepared.

A prediction that has started can be reconsidered after 15 seconds.
Only a confirmed cache hit suppresses that card for ten minutes. One
prediction can wait for a future stream timestamp without occupying the
active preparation slot. A matching tap takes over its work and cancels
the speculative timeout. Resuming without a tap requires idle capacity.

The watch session owns one pending playback retry. A readiness event or
the 250 ms fallback timer can trigger it once. Source replacement, failure
and navigation cancel both the timer and event listeners. Playback blocked
by browser policy still presents the Play button.

Use `playback_prediction_total` to compare ready hits, joins while still
loading, unused preparations after five minutes, and cancelled or failed
attempts. Group by `source` to separate list ranking (`ranked`), settled
cards (`feed`), queue entries (`queue`) and explicit presses (`touch`).
For the installed iPhone app, filter `player_tap_target_total` and
`player_iphone_tap_to_first_frame_ms` by `device="iphone_pwa"`. Divide
the increase for `result="within_2s"` by the increase for both results.
The timer starts on press for a confirmed tap, or click for keyboard
navigation. Direct visits and automatic transitions have no tap time.

On iPhone and iPad a supported watch link starts the media element during
the original gesture. The watch page adopts that element and its media source.
The player's saved mute preference still applies. If the browser refuses
playback, a centered Play button appears when the stream is ready.

Use `player_tap_stage_ms` to locate load start, buffer readiness, the
browser's play event and playback start relative to the tap. For
`player_tap_play_ms`, group by `origin` (tap, ready or manual) and
`result` (requested, accepted, blocked or interrupted). A play event
can precede buffer readiness. Measure the two-second goal with the first
moving frame, since waiting for a second tap also affects the viewer.

Match `playback-startup-server` and `playback-startup-client` logs by
`playbackAttemptId`. The server records each traced watch and manifest
request, including cache hits and joins. For a join, `buildMs` includes
work before the tap and `requestMs` measures only the caller's wait.
The stage clocks count overlapping audio and video work once within
each stage. Extraction, waiting for eligibility and validation can run
concurrently, so their times need not add up to the build duration.
The client reports buffer duration separately from time between playable
data with play intent and the first moving frame. Missing measurements remain
null. Failed starts and early exits have separate outcomes. Associate
these events only when a client report arrives. The aggregate histograms
`playback_startup_stage_ms` and `player_startup_stage_ms` omit attempt IDs.

The server log's optional `lookupMs` records extraction slot wait, cold
or reused worker pipe time, worker setup and the stages completed before
the manifest was ready. A missing stage may still be running. A pipe
measurement includes worker processing. A queued tap skips speculative
worker warmup, and the worker initializes renewal options only on demand.

`playback_worker_duration_ms` measures the full quick and standard calls.
`playback_worker_stage_ms` includes initialization (`initialize`), page and
player lookup (`initial`), response reads (`read`), embedded JSON decoding
(`embedded`), format enumeration (`formats`), JavaScript execution (`runtime`),
and output preparation (`compact`). The `tracks` value measures elapsed time to
the first track message. These timings overlap each other and the `extract`,
`cpu` and `open` measurements. Use `parse` for the web process's result parsing.

For an unambiguous on-demand selection, the server can deliver validated
audio and video while the same worker finishes chapters, subtitles, preview
sheets and the full format list. `playback_early_media_total` counts these
early selections. `playback_details_after_media_ms` measures remaining worker
time after selection. A speculative probe alone cannot publish any tracks.
`playback_early_renewals_total` counts generations that skipped redundant
media probes after every initial link was rejected.

## Verification

```sh
pnpm run typecheck
pnpm run lint
pnpm run test:all
pnpm run test:player
pnpm run test:e2e
pnpm run test:pg
```

The suites are separated so local checks do not require every optional service.
PostgreSQL and browser/player coverage can run only when those dependencies are
available.

## Stack

TypeScript · Express · EJS · Shaka Player · SQLite/PostgreSQL · Redis/BullMQ ·
POSIX storage · Playwright · Docker · Nginx · Varnish

## Scope

This is self-hosted personal software, not an official YouTube client. Operators
are responsible for their environment, credentials, network policy, and
compliance with services they connect to.
