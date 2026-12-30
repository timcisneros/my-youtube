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
