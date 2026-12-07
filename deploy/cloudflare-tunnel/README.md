# Cloudflare Tunnel production profile

This profile runs one persistent Node process and one `cloudflared` connector.
It uses SQLite and local download storage in a named Docker volume, publishes no
host port, and keeps the complete private application behind Cloudflare Access.
Only signed video-sharing capabilities are public.

## 1. Create the Tunnel and Access applications

In Cloudflare Zero Trust:

1. Create a remotely managed Tunnel and add one public hostname matching
   `PUBLIC_BASE_URL`. Set its service to `http://app:3000`.
2. Create a self-hosted Access application for the hostname with an empty path
   (the catch-all). Add an `Allow` policy limited to your own identity. Copy its
   application audience tag into `CLOUDFLARE_ACCESS_AUD`.
3. Create a separate, more-specific self-hosted application containing these
   public hostname paths, with a `Bypass` / `Include Everyone` policy:

   - `/watch`
   - `/live/*`
   - `/oembed`
   - `/share/*`
   - `/embed-player.css`
   - `/favicon.ico`

Cloudflare evaluates the more-specific path application first. Keep the bypass
list exact: do not bypass `/api/*`, `/ws/*`, `/downloads/*`, or the hostname
catch-all. The origin repeats the same allowlist and validates every private
request's `Cf-Access-Jwt-Assertion`, so the dashboard policy is not the only
security boundary.

Do not enable the Tunnel's global **Protect with Access** switch for this mixed
public/private hostname; it would reject the signed share paths before the app
can validate their capabilities. The app performs Access JWT validation for the
private paths and WebSocket upgrade itself.

## 2. Configure and start

From the repository root:

```sh
cp deploy/cloudflare-tunnel/.env.example deploy/cloudflare-tunnel/.env
openssl rand -hex 32
docker compose --env-file deploy/cloudflare-tunnel/.env \
  -f deploy/cloudflare-tunnel/compose.yml config --quiet
docker compose --env-file deploy/cloudflare-tunnel/.env \
  -f deploy/cloudflare-tunnel/compose.yml up -d --build
```

Put the generated secret and Cloudflare values into the untracked `.env` before
running `config`. The app container intentionally uses `dist/server.js`, not the
cluster entrypoint: SQLite, the in-process event topics, session storage, and
background coordination all remain coherent in one process.

The persistent volume contains the database, sessions, downloads, and uploaded
`cookies.txt`. Back it up before host migrations or destructive Docker volume
maintenance.

Set `YOUTUBE_COOKIE_OPERATOR_EMAILS` to the comma-separated verified Access
email addresses allowed to manage the server's YouTube cookie file and run
cookie-based account imports. An empty list leaves the management endpoints
closed. On hosts without Cloudflare Access, provision a YouTube-only cookie
file through the host's administrative access using `COOKIES_FILE_PATH`.

## 3. Validate the boundary

Use a private browser session to open the root URL. Cloudflare Access should
authenticate once and the app should open directly without its local `Enter`
screen. Then verify:

```sh
curl -I https://video.example.com/
curl -I 'https://video.example.com/watch?v=dQw4w9WgXcQ'
curl -I https://video.example.com/api/stream/dQw4w9WgXcQ/offline-bundle
```

Without an Access session, the root and offline-bundle requests must be denied;
the watch metadata page may be public. Media and poster URLs emitted by that
page contain independently scoped, expiring HMAC capabilities.

Check the containers with:

```sh
docker compose --env-file deploy/cloudflare-tunnel/.env \
  -f deploy/cloudflare-tunnel/compose.yml ps
docker compose --env-file deploy/cloudflare-tunnel/.env \
  -f deploy/cloudflare-tunnel/compose.yml logs --tail=100 app cloudflared
```

To deploy a new revision, pull or check out the revision and rerun `up -d
--build`. Docker keeps the named data volume while replacing the immutable app
container.

## Operational limits

This is the reliable free/small-host profile, not a horizontally scaled one.
Keep exactly one app replica. A second replica would require PostgreSQL plus
Redis-backed sessions, locks, queues, and cross-process event delivery. The
Tunnel connector may be restarted independently; it creates outbound
connections and does not expose the origin port.
