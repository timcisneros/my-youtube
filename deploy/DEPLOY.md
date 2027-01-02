# my-youtube Deployment Guide

Production deployment guide for my-youtube — a privacy-focused YouTube frontend
that proxies all content through your own infrastructure with zero Google tracking
reaching your users.

**Architecture overview**: Express web app (cluster mode) + BullMQ extraction workers
+ Redis (cache/queue/sessions) + PostgreSQL or SQLite (metadata) + bounded local download storage
+ nginx (reverse proxy/TLS).

---

## Table of Contents

1. [Production Releases](#production-releases)
2. [Single Machine (1-10K users)](#single-machine-1-10k-users)
3. [Docker Deployment (10K-100K users)](#docker-deployment-10k-100k-users)
4. [Multi-Region (100K-1M+ users)](#multi-region-100k-1m-users)
5. [Monitoring & Alerting](#monitoring--alerting)
6. [Security Hardening](#security-hardening)
7. [Maintenance](#maintenance)

---

## Production Releases

Use `.github/workflows/production-release.yml` for releases to the small-host
production profile. A successful `CI` run caused by a push to `master`
automatically releases that exact tested commit if it is still the branch tip.
The workflow checks the branch again before deployment and skips superseded runs.
Pull requests and failed or cancelled CI runs never deploy. The workflow can also
be started manually for a specific commit, tag, or branch; manual releases repeat the complete verification
gate before publishing. A release is built once and published as separate
application and edge images. The production host never runs `git pull`,
`pnpm install`, or `docker compose build`.

The release controller performs these steps under an exclusive host lock:

1. Pull the new commit-tagged images and verify the Compose configuration.
2. Make a timestamped online data-volume backup while the healthy slot continues serving.
3. Run backward-compatible expand migrations as a one-shot container.
4. Start the inactive application slot and require `/health/ready` before handoff.
5. Reload Nginx and wait for `/health/ready` to identify the candidate release
   through the configured public URL or directly through the gateway.
6. Record the release while retaining the previous healthy slot for immediate rollback.

Database migrations must remain backward-compatible with the immediately previous
application release because rollback changes images, not database contents. The
blue/green handoff does not intentionally interrupt application traffic; existing
connections drain against the previous slot while new connections use the candidate.

### Account upgrade

Back up the application volume and run the expand migrations before the
new web process starts. The shared `local` library is preserved. Old guest
sessions lose access. Public registration cannot select a library ID or the
reserved `owner` username.

To activate an existing shared library, generate a private recovery code on
the operator's machine. Send only its digest to the running application over
SSH. Substitute the production host and active web container.

```bash
umask 077
code_file=$(mktemp "$HOME/my-youtube-owner.XXXXXXXX")
openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > "$code_file"
sha256sum "$code_file" | cut -d' ' -f1 |
  ssh HOST docker exec -i ACTIVE_WEB_CONTAINER node dist/scripts/provision-owner.js
```

Open `/auth/recover` over HTTPS, enter `owner` and the contents of the
private file, choose a password, and save the replacement recovery code.
The provisioning command refuses to overwrite an existing account.
Keep any rollback target at or after the guest-isolation fix. Older images
give all visitors access to the original library.

### HTTPS on an IP address

The Compose edge can publish a TLS listener with
`PRODUCTION_TLS_BIND=0.0.0.0:443`. Set `PUBLIC_BASE_URL` to the HTTPS origin.
A TLS listener requires an Nginx `.release-state/nginx/operator-*.conf` include
with certificate paths under `/etc/nginx/runtime/tls`. Keep the key readable
only by the Nginx master. Redirect HTTP application requests to the fixed
HTTPS origin while retaining the readiness and ACME challenge paths.

For the small-host IP deployment, the Certbot container mounts
`.release-state/letsencrypt` at `/etc/letsencrypt` and
`.release-state/nginx/acme` at `/webroot`. Serve only the latter directory's
`.well-known/acme-challenge/` over HTTP. After initial webroot issuance,
run `deploy/renew-ip-tls.sh PUBLIC_IP` twice daily as the deployment user.
This helper expects Docker access, noninteractive sudo for the protected
certificate files, and the `my-youtube-edge-1` gateway. It copies changed
certificates and reloads Nginx after validating the configuration.
Back up the ACME directory separately from the application data.

### One-time production host setup

Install Docker Engine with the Compose plugin and `flock` (from `util-linux`).
Create a deployment directory, then copy and edit the production environment:

```bash
sudo install -d -o "$USER" -g "$USER" -m 750 /opt/myyoutube-production/deploy
cp deploy/production.env.example /opt/myyoutube-production/.env.production
chmod 600 /opt/myyoutube-production/.env.production
```

Set `APP_DATA_VOLUME` to the existing volume name before the first managed
release. An incorrect name creates a fresh empty database. For private GHCR
packages, authenticate the host once using a narrowly scoped token with
`read:packages`:

```bash
docker login ghcr.io
```

Keep TLS at the host reverse proxy or tunnel and forward it to
`127.0.0.1:8080` (or `PRODUCTION_PORT`). The app port itself is never published.

On a host with working Docker IPv6 egress, set `COMPOSE_PROFILES=youtube-ipv6`
and `YOUTUBE_UPSTREAM_PROXY_URL=http://youtube_ipv6:3128` in `.env.production`
to use the internal YouTube relay. The relay accepts HTTPS tunnels to the app's
YouTube upstreams and has no published ports or access to the application
volume. The controller starts it and verifies a YouTube request over IPv6 before
starting the candidate web slot. After the first rollout, set
`YOUTUBE_IPV6_RELAY_RELEASE` to the deployed commit to keep the relay running
across application releases. Upgrade that pin when deploying relay changes.

### Playback startup

The single-extractor production profile keeps a playback helper running.
It compiles the shared public player program and opens a fresh cookie jar for
each video. It reuses the public script URL for up to ten minutes and
discards that hint if extraction fails. Set `YTDLP_PLAYBACK_WORKER=0` to use
the ordinary command line. Each slot starts with a 208 MiB soft reservation.
After gateway readiness confirms a deployment or rollback, the controller
assigns 256 MiB to the serving slot and 32 MiB to standby. Both retain
the 640 MiB hard limit. Standby keeps its web server running for draining
and rollback. Every 15 seconds it checks for the container-local
`/tmp/my-youtube-standby` marker and stops its helper if idle. The next
extraction starts the helper on demand. The controller removes the marker
on promotion. Older images ignore the marker.

Opening an authenticated list lets the serving slot restart a missing
helper for the next 45 seconds, with at most one warm start per 30 seconds.
This requires idle capacity and no verification pause. It reuses the
ordinary helper and does not extract a video or open a viewer cookie jar.
`playback_browse_warm_starts_total` counts those starts.

The helper lists formats without planning a download. HTTP connections are
pooled within each lookup. As soon as an eligible VOD response identifies
media hosts, the server can open up to two verified TLS connections through
the configured route. This sends no media requests or signed paths.
Unused connections expire after four seconds. A timed hint just before
track availability can extend an unclaimed connection up to six seconds
from when it opened. A matching request waits at
most 150 ms for a pending connection before connecting normally.
The helper can send one eligible audio and one
video track independently before the full selection. The web process can
start bounded range checks or read a missing MP4 index while extraction
finishes. A provisional probe can be reused only for the exact signed URL
and matching layout in the selected formats. On a single web process
with local caches, a complete, unambiguous on-demand track list can start
playback as soon as both audio and video pass validation. The same worker
retains its slot and finishes all metadata. Only its full result goes into
the extraction cache. Chapters and captions can join that pending lookup.
Live playback, ambiguous audio and shared caches keep the full response path.

For interactive VOD with quality updates, the initial audio and video
checks get first access to connections. The other selected qualities
start in parallel as soon as either check finishes or after 100 ms.
When a direct track has a future availability time, the server first
looks for an eligible equivalent with matching quality and language.
Otherwise it waits outside the media and extractor queues and can
prepare a connection 350 ms before the track becomes available.
For delays beyond the 15-second preparation window, the server can
return `Retry-After` if no other source is usable. For a retained VOD
generation due within 30 seconds, a matching `mediaReadySeconds` value
lets the player retry once in the same load without forcing extraction.
Verification and ordinary long backoffs keep the manual retry path. The
`playback_availability_wait_ms` histogram records time spent waiting
per track. Concurrent waits overlap.
When multiple equivalent copies are deferred, the earliest eligible copy
gets priority. Combined MP4 files must also match the separate audio and
video quality requirements. If all three representative video tracks are
deferred, an intermediate AVC resolution can start the same VOD session
if its audio and video become available earlier than the original pair.
The player requests quality updates for that generation with the number
of known video tracks. Each partial response must increase that number.
A delayed resolution cannot hold back a validated HD option. Updates add
tracks without changing the current playback position or manual selection.
Older clients requesting the generation alone still receive the final list.

When an on-demand stream is deferred, the server checks for an immediately
usable HLS or progressive alternative in the same extraction. To take
priority, the alternative must match the selected resolutions, codecs,
frame rates, audio language, channel layout and per-track bitrates. Only
spare media slots can run these checks, for up to 1.2 seconds within the
existing delay. The first validated alternative wins. If uncertain, keep
the usual provider order. Live DVR and excluded providers keep their
existing rules. Compare `playback_opening_candidates_total` and
`playback_opening_lead_ms` with `playback_early_provider_total`. The first
two describe metadata eligibility. Only the last counts validated switches.
An `opening_only` match cannot replace the adaptive list across incompatible
timelines. The server checks HLS masters independently and considers
matching MP4 copies before collapsing duplicate resolutions.

If a required track still has no successful response after 400 ms and an
outbound slot is free, the server can check one equivalent alternative.
The original continues. This applies to on-demand playback with local
quality updates. Optional qualities alone never trigger a backup.

On a single worker without Redis, phone feeds can request preparation
after a card stays centered for 400 ms. Scrolling adds a 75 ms debounce.
When autoplay is enabled on a single-extractor server, the queue can
request the next video after eight seconds of stable playback with at
least six seconds buffered at the current speed. The usual prefetch
and seamless handoff still run near the end. Data Saver, slow networks,
hidden pages and live playback disable early queue preparation.

Feed and queue predictions share one interruptible job. The server
checks extractor and media queues, normalized CPU load, available
memory and Linux pressure. It spaces starts by 12 seconds when idle
or 30 seconds under moderate load and declines them under heavy load.
Predictions may only use the first half of the extraction quota,
rounded down. The default leaves three of five lookups for normal use.
`playback_preparation_total` records each decision by source. Check
`playback_preparation_outcomes_total` for completed or cancelled work.
One extra prediction can wait without holding the active slot. Its
15-second active budget pauses during the wait, which is also capped at
15 seconds. The server rechecks load before waking the prediction.
`playback_preparation_waits_total` counts these waits.

The relay shares simultaneous lookups of a hostname, then discards the
DNS result. The application pools verified tunnels. Use
`upstream_relay_stage_ms` to separate DNS and TCP setup on the relay,
TLS negotiation in the app and the wait for response headers. Reused
tunnels incur only the last stage. Use `playback_partial_probes_total`,
`playback_track_check_ms` and `playback_backup_checks_total` to see which
audio and video checks started early, took time or needed an alternative.
`playback_preconnect_total` counts connections opened and used.
`playback_selection_total` distinguishes complete, provisional and invalid
selections. `playback_hint_reason_total` counts reasons such as deferred
availability, missing indexes or ambiguous selections. A single lookup
can record multiple reasons. `playback_discarded_probes_total` counts
probes that did not match the final selection.

When every initial track expires and a standard lookup succeeds, the next
lookup within one minute starts with that method. Recoveries on two different
videos within five minutes extend this to four lookups. A successful quick
lookup or a rejected standard generation clears the preference.

Use `playback_media_head_start_ms` to see how early validation began and
`playback_preferred_standard_total` to count learned choices. The server's
`manifest_build_duration_seconds` measures manifest creation. Use
`player_tap_to_first_frame_ms` with `preparation="unprepared"` to measure
startup on the viewing device.

For regular on-demand MP4 streams, the server can include the end offset of
the first segment in the DASH manifest. Compatible clients request that
segment together with its initialization and index. Missing hints, seeks and
offline playback still use the original ranges.
For browsers starting at a different resolution, validation also retains
up to 16 KiB of initialization and index bytes per alternate video track.
The separate index cache holds at most 16 entries per web process.
Each range reader can consume a complete requested span as it arrives.
Cancelling a reader leaves the shared transfer available to others.
An upstream failure invalidates the entry for all remaining readers.

To exercise the helper before traffic reaches a new web slot, set
`YTDLP_WARMUP_VIDEO` to the 11-character ID of a public test video. This
optional startup check allows 25 seconds for format discovery using your
configured YouTube session. It then allows up to 3.5 seconds to validate
one eligible audio and video pair, requesting up to 16 KiB per track
without cookies, and builds a DASH manifest in memory. It discards the
result without populating viewer caches, playback timings or history.
Check `playback_warmup_total` for the outcome of media validation.
If warmup fails, a local serving worker can retry twice within five
minutes. The first idle check runs after 45 seconds. Busy checks
repeat every 15 seconds and retries are at least a minute apart.
Foreground playback interrupts recovery. Standby and shutdown cancel it.
Verification pauses and normal admission limits still apply. Monitor
`playback_startup_warmup_failures_total` and `playback_warmup_retries_total`.
Leave the setting empty to skip the check.

### GitHub production environment

Create a GitHub environment named `production` and configure:

| Name | Kind | Purpose |
| --- | --- | --- |
| `PRODUCTION_HOST` | Variable | SSH hostname or IP |
| `PRODUCTION_USER` | Variable | Unprivileged user allowed to operate Docker |
| `PRODUCTION_DEPLOY_PATH` | Variable | Absolute path, e.g. `/opt/myyoutube-production` |
| `PRODUCTION_HEALTH_URL` | Variable | Public HTTPS origin used for the final readiness check |
| `PRODUCTION_SSH_PRIVATE_KEY` | Secret | Dedicated deployment key |
| `PRODUCTION_SSH_KNOWN_HOSTS` | Secret | Pinned `known_hosts` entry; never use `StrictHostKeyChecking=no` |

For fully automatic continuous deployment, do not configure required reviewers
on the `production` environment. Add a required reviewer if you prefer CI-approved
releases to pause for a human deployment approval. In either mode, GitHub resolves
the release to a full commit SHA, publishes non-overwritable SHA tags with
provenance attestations, verifies the application through the production edge,
and then performs the health-gated blue/green handoff. A rerun reuses any
published image whose revision and source labels match, then verifies the
resulting pair through the edge contract. **Production release** can
still be run manually to redeploy another ref; that path runs the full release
test suite itself because it is not inheriting a completed `CI` run.

The workflow seeds the asset directory from the last healthy edge image before
building both images. This lets a watch page from the previous release still
fetch its matching player bundle after the handoff. For a release built outside
the workflow, run `node scripts/seed-runtime-assets.mjs <prior-edge-image>` in
the build checkout. Pass the paths printed by the script after the app and edge
image arguments to `sh scripts/verify-edge-runtime.sh` before deploying.

For an operator-initiated rollback on the host:

```bash
cd /opt/myyoutube-production
deploy/production-release.sh rollback
```

Backups are stored under `backups/` and retained for 30 days. Copy them to a
separate machine or object store; a backup on the same host is not disaster
recovery.

---

## Single Machine (1-10K users)

Recommended specs: 4 vCPU, 8GB RAM, 100GB+ SSD (NVMe preferred).

### 1. Install Prerequisites

```bash
# Ubuntu 22.04 / 24.04
sudo apt update && sudo apt upgrade -y

# Node.js 22 (via NodeSource)
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
sudo apt install -y nodejs

# ffmpeg (required for yt-dlp post-processing)
sudo apt install -y ffmpeg

# yt-dlp (reviewed, checksum-pinned release)
sudo curl --fail --location \
  https://github.com/yt-dlp/yt-dlp/releases/download/2026.08.19/yt-dlp \
  -o /usr/local/bin/yt-dlp
echo '1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6  /usr/local/bin/yt-dlp' \
  | sha256sum --check -
sudo chmod +x /usr/local/bin/yt-dlp

# nginx + certbot
sudo apt install -y nginx certbot python3-certbot-nginx

# Redis is required for clustered sessions, shared caches, and BullMQ queues.
sudo apt install -y redis-server
sudo systemctl enable redis-server
```

Verify versions:

```bash
node --version    # v22.x
yt-dlp --version  # 2024.x or later
ffmpeg -version   # 6.x or later
nginx -v          # 1.18+
```

### 2. Create Application User

```bash
sudo useradd -r -m -s /bin/bash myyoutube
sudo mkdir -p /opt/myyoutube
sudo chown myyoutube:myyoutube /opt/myyoutube
```

### 3. Clone and Install

```bash
sudo -u myyoutube bash
cd /opt/myyoutube
git clone https://your-repo-url.git app
cd app
corepack enable
YOUTUBE_DL_SKIP_DOWNLOAD=1 pnpm install --frozen-lockfile
pnpm run build
pnpm prune --prod
```

### 4. Configure Environment

```bash
sudo mkdir -p /etc/myyoutube
sudo tee /etc/myyoutube/env << 'EOF'
NODE_ENV=production
PORT=3000

# Database: leave unset for SQLite, or set for PostgreSQL
# DATABASE_URL=postgres://myyoutube:secretpassword@localhost:5432/myyoutube

# Redis: required by the default clustered production entrypoint
REDIS_URL=redis://localhost:6379

# Session secret — generate with: openssl rand -hex 32
SESSION_SECRET=CHANGE_ME_GENERATE_WITH_openssl_rand_hex_32

# Stream token secret — generate with: openssl rand -hex 32
STREAM_SECRET=CHANGE_ME_GENERATE_WITH_openssl_rand_hex_32

# Extraction concurrency
MAX_CONCURRENT_YTDLP=4
YTDLP_MAX_QUEUE=128
YTDLP_QUEUE_TIMEOUT_MS=75000
EXTRACTION_DEADLINE_MS=75000
# Start the lightweight Innertube path shortly after yt-dlp; first usable wins.
INNERTUBE_HEDGE_DELAY_MS=750
MAX_EXTRACTION_WORKERS=2
EXTRACTION_QUEUE_MAX_JOBS=200
# Preserve 50 of those admission slots for clicked playback instead of prefetch.
EXTRACTION_QUEUE_PLAYBACK_RESERVE=50
EXTRACTION_QUEUE_JOB_MAX_AGE_MS=180000

# Bound offline-download ingress and prevent one requester filling the queue.
DOWNLOAD_QUEUE_MAX_JOBS=100
DOWNLOAD_QUEUE_MAX_JOBS_PER_OWNER=5
DOWNLOAD_QUEUE_JOB_MAX_AGE_MS=600000
DOWNLOAD_MAX_FORMAT_BYTES=12884901888
DOWNLOAD_MAX_VIDEO_BYTES=21474836480
DOWNLOAD_STORAGE_MAX_BYTES=214748364800
DOWNLOAD_MIN_FREE_BYTES=2147483648
DOWNLOAD_MIN_FREE_RATIO=0.05
DOWNLOAD_UNKNOWN_FORMAT_RESERVATION_BYTES=2147483648
DOWNLOAD_PART_MAX_AGE_MS=21600000

# nginx is the one trusted reverse-proxy hop on this deployment
TRUST_PROXY_HOPS=1
STATUS_MAX_CONNECTIONS=1000
STATUS_MAX_CONNECTIONS_PER_IP=8
STATUS_CONNECTION_MAX_AGE_MS=45000
DURATION_STATUS_MAX_AGE_MS=30000

# Coalesce progress updates and bound database write pressure
WATCH_TIME_MAX_PENDING=10000
WATCH_TIME_WRITE_CONCURRENCY=4

# Bound cold SQLite reads and distinct in-flight request keys
SQLITE_EXPLORE_WORKER_MAX_PENDING=64
SQLITE_EXPLORE_WORKER_TIMEOUT_MS=5000
SINGLEFLIGHT_MAX_KEYS=500
MAX_METADATA_INFLIGHT=256

# Aggregate active upstream media bodies across web workers
OUTBOUND_MEDIA_GLOBAL_CONCURRENCY=128
OUTBOUND_MEDIA_MAX_QUEUE=512
OUTBOUND_MEDIA_QUEUE_TIMEOUT_MS=10000

# Bound hostile/accidental deep OFFSET requests.
PAGINATION_MAX_PAGE=2500
EOF

sudo chmod 600 /etc/myyoutube/env
sudo chown myyoutube:myyoutube /etc/myyoutube/env
```

### 5. Install Systemd Services

```bash
# Copy from deploy/systemd/
sudo cp deploy/systemd/myyoutube.service /etc/systemd/system/
sudo cp deploy/systemd/myyoutube-worker.service /etc/systemd/system/

sudo systemctl daemon-reload
sudo systemctl enable myyoutube myyoutube-worker
sudo systemctl start myyoutube myyoutube-worker
```

Check status:

```bash
sudo systemctl status myyoutube
sudo journalctl -u myyoutube -f
sudo journalctl -u myyoutube-worker -f
```

### 6. Configure nginx

```bash
# Copy nginx config (adjust server_name and paths)
sudo cp /opt/myyoutube/app/nginx.conf /etc/nginx/sites-available/myyoutube

# Edit: replace yourtube.example.com with your domain
# Edit: replace /path/to/my-youtube with /opt/myyoutube/app
sudo nano /etc/nginx/sites-available/myyoutube

# Add cache zones to the http block in /etc/nginx/nginx.conf:
# proxy_cache_path /var/cache/nginx/poster levels=1:2 keys_zone=poster_cache:10m max_size=1g inactive=24h;
# proxy_cache_path /var/cache/nginx/storyboard levels=1:2 keys_zone=storyboard_cache:10m max_size=2g inactive=24h;

sudo ln -s /etc/nginx/sites-available/myyoutube /etc/nginx/sites-enabled/
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx
```

### 7. Let's Encrypt TLS

```bash
sudo certbot --nginx -d yourtube.example.com
# certbot auto-renews via systemd timer; verify:
sudo systemctl list-timers | grep certbot
```

### 8. Backup Strategy

**SQLite (default database)**:

```bash
# SQLite hot backup via .backup command (safe with WAL mode)
sudo -u myyoutube sqlite3 /opt/myyoutube/app/data/tags.db ".backup /opt/myyoutube/backups/tags-$(date +%Y%m%d).db"
sudo -u myyoutube sqlite3 /opt/myyoutube/app/data/sessions.db ".backup /opt/myyoutube/backups/sessions-$(date +%Y%m%d).db"

# Cron: daily backup at 3am
echo '0 3 * * * myyoutube sqlite3 /opt/myyoutube/app/data/tags.db ".backup /opt/myyoutube/backups/tags-$(date +\%Y\%m\%d).db"' | sudo tee /etc/cron.d/myyoutube-backup
```

**PostgreSQL (when DATABASE_URL is set)**:

```bash
# pg_dump with compression
pg_dump -U myyoutube -h localhost myyoutube | gzip > /opt/myyoutube/backups/pg-$(date +%Y%m%d).sql.gz

# Cron: daily backup at 3am
echo '0 3 * * * myyoutube pg_dump -U myyoutube -h localhost myyoutube | gzip > /opt/myyoutube/backups/pg-$(date +\%Y\%m\%d).sql.gz' | sudo tee /etc/cron.d/myyoutube-backup
```

**Retention**: keep 7 daily, 4 weekly, 3 monthly backups. Use logrotate or a simple
script to prune old files.

**Download storage**:

```bash
# Rsync data directory to backup location
rsync -a /opt/myyoutube/app/data/downloads/ /opt/myyoutube/backups/downloads/
```

---

## Docker Deployment (10K-100K users)

Uses the provided `docker-compose.yml` which includes PostgreSQL, dedicated
coordination/cache Redis instances, the web app, and extraction/download workers.

### 1. Prepare Host

```bash
sudo apt install -y docker.io docker-compose-plugin
sudo usermod -aG docker $USER
# Log out and back in for group change to take effect
```

### 2. Configure

```bash
cd /opt/myyoutube/app

# Create .env file
cat > .env << 'EOF'
POSTGRES_PASSWORD=your-strong-pg-password-here
SESSION_SECRET=generate-with-openssl-rand-hex-32
STREAM_SECRET=generate-with-openssl-rand-hex-32
MAX_CONCURRENT_YTDLP=4
YTDLP_MAX_QUEUE=128
YTDLP_QUEUE_TIMEOUT_MS=75000
EXTRACTION_DEADLINE_MS=75000
INNERTUBE_HEDGE_DELAY_MS=750
MAX_EXTRACTION_WORKERS=2
EXTRACTION_REPLICAS=2
OUTBOUND_MEDIA_GLOBAL_CONCURRENCY=128
EOF

chmod 600 .env
```

### 3. Start Full Stack

```bash
docker compose up -d

# Verify all services are healthy
docker compose ps
docker compose logs -f web
```

### 4. Scaling Extraction Workers

The extraction-worker service can be scaled independently:

```bash
# Scale to 4 extraction worker containers
docker compose up -d --scale extraction-worker=4

# Each worker runs MAX_EXTRACTION_WORKERS concurrent yt-dlp processes
# Total extraction concurrency = EXTRACTION_REPLICAS * MAX_EXTRACTION_WORKERS
# E.g., 4 containers * 2 workers each = 8 concurrent extractions
```

### 5. Edge Cache and TLS

Compose includes an `edge` Nginx service on `${PORT:-3000}`. It is the only
published application port and keeps a bounded persistent cache for posters,
thumbnails, and VOD storyboard sheets. Express remains private on the Compose
network.

For a public hostname, terminate TLS at a host/load-balancer proxy and forward
to the configured Compose `PORT`:

```bash
# Forward to 127.0.0.1:${PORT:-3000}
# Set up Let's Encrypt as in the single-machine section.
# Do not bypass the Compose edge service or thumbnail cache misses will reach Node.
```

### 6. Monitoring

```bash
# Real-time resource usage
docker stats

# Logs with timestamps
docker compose logs -f --timestamps

# Individual service logs
docker compose logs -f extraction-worker
docker compose logs -f postgres
```

### 7. Log Aggregation

For production, ship Docker logs to a central location:

```bash
# Option A: Docker logging driver to syslog
# In docker-compose.yml, add to each service:
#   logging:
#     driver: syslog
#     options:
#       syslog-address: "udp://logserver:514"
#       tag: "myyoutube-{{.Name}}"

# Option B: Loki + Promtail (lightweight, Grafana-native)
# Install Promtail on the Docker host, configure it to scrape
# /var/lib/docker/containers/*/*.log

# Option C: Vector.dev (Rust-based, low overhead)
# Single binary that tails Docker logs and ships to any destination
```

### 8. Backup Volumes

```bash
# Stop services for consistent backup (or use pg_dump for live backup)
docker compose stop

# Backup all named volumes
for vol in pg_data redis_data app_data; do
  docker run --rm -v "$(basename $(pwd))_${vol}:/data" -v /opt/myyoutube/backups:/backup \
    alpine tar czf "/backup/${vol}-$(date +%Y%m%d).tar.gz" -C /data .
done

docker compose start

# Or live PostgreSQL backup (no downtime):
docker compose exec postgres pg_dump -U myyoutube myyoutube | gzip > backup.sql.gz
```

### 9. Updates

Do not update production from a mutable checkout. Use the [Production
Releases](#production-releases) workflow above. The full-stack Compose file is
still useful for staging and capacity testing, but `up --build` is not the
production release mechanism. yt-dlp is pinned and checksum-verified in the
Dockerfile; update that pin through a reviewed source change and release it as a
new image.

---

## Multi-Region (100K-1M+ users)

### Architecture

```
                        +------------------+
                        |  Geographic DNS  |
                        |  (Cloudflare)    |
                        +--------+---------+
                                 |
                 +---------------+---------------+
                 |                               |
         +-------+-------+             +--------+--------+
         |  Region: EU   |             |  Region: US     |
         +-------+-------+             +--------+--------+
                 |                               |
    +------------+------------+     +------------+------------+
    |            |            |     |            |            |
+---+---+  +----+----+  +----+--+  +---+---+  +----+----+  +----+--+
| Nginx |  | Varnish |  | nginx |  | Nginx |  | Varnish |  | nginx |
| LB    |  | Cache   |  | LB    |  | LB    |  | Cache   |  | LB    |
+---+---+  +----+----+  +---+---+  +---+---+  +----+----+  +---+---+
    |            |           |          |            |           |
    +------+-----+-----------+          +------+-----+-----------+
           |                                   |
    +------+------+                     +------+------+
    |  Web Cluster|                     |  Web Cluster|
    |  (2-4 nodes)|                     |  (2-4 nodes)|
    +------+------+                     +------+------+
           |                                   |
    +------+------+                     +------+------+
    |  Extraction |                     |  Extraction |
    |  Workers    |                     |  Workers    |
    |  (4-8 VPS)  |                     |  (4-8 VPS)  |
    +------+------+                     +------+------+
           |                                   |
    +------+------+                     +------+------+
    |  Redis      |                     |  Redis      |
    |  Sentinel   |                     |  Sentinel   |
    +------+------+                     +------+------+
           |                                   |
           +---------------+-------------------+
                           |
                  +--------+--------+
                  |  PostgreSQL     |
                  |  Primary + Read |
                  |  Replicas       |
                  +-----------------+
```

### Geographic DNS Routing

Using Cloudflare (example):

1. Create two A/AAAA records for your domain, one per region
2. Enable Cloudflare Load Balancing with geo-steering
3. Create health checks for each region's nginx endpoint

```
# Cloudflare Load Balancer config (via dashboard or API)
Pool: eu-pool
  Origins: eu-web-1.example.com, eu-web-2.example.com
  Health check: GET /health/ready -> expect 200

Pool: us-pool
  Origins: us-web-1.example.com, us-web-2.example.com
  Health check: GET /health/ready -> expect 200

Steering: Geographic
  EU traffic -> eu-pool (fallback: us-pool)
  US traffic -> us-pool (fallback: eu-pool)
```

**Important privacy note**: If using Cloudflare proxy mode (orange cloud), TLS
terminates at Cloudflare and they can see request content. For maximum privacy,
use Cloudflare DNS-only mode (grey cloud) and terminate TLS on your own servers
with Let's Encrypt.

### PostgreSQL Primary + Read Replicas

**Option A: Managed PostgreSQL (recommended for simplicity)**

- [Neon](https://neon.tech) - serverless PG with branching, free tier
- [Supabase](https://supabase.com) - managed PG, good free tier
- Any managed PG that supports read replicas

Set `DATABASE_URL` to the primary for writes, optionally configure read replicas
for the web tier (requires app-level read/write splitting — not yet implemented).

**Option B: Self-hosted with Patroni (maximum control)**

```bash
# On 3 nodes (1 primary + 2 replicas):
sudo apt install -y postgresql-16 patroni python3-etcd

# /etc/patroni/patroni.yml on each node:
scope: myyoutube
name: pg-node-1  # unique per node

restapi:
  listen: 0.0.0.0:8008
  connect_address: THIS_NODE_IP:8008

etcd3:
  hosts: etcd1:2379,etcd2:2379,etcd3:2379

bootstrap:
  dcs:
    ttl: 30
    loop_wait: 10
    retry_timeout: 10
    maximum_lag_on_failover: 1048576
    postgresql:
      use_pg_rewind: true
      parameters:
        max_connections: 200
        shared_buffers: 2GB
        wal_level: replica
        max_wal_senders: 5
        max_replication_slots: 5
  initdb:
    - encoding: UTF8
    - data-checksums

postgresql:
  listen: 0.0.0.0:5432
  connect_address: THIS_NODE_IP:5432
  data_dir: /var/lib/postgresql/16/main
  authentication:
    superuser:
      username: postgres
      password: CHANGE_ME
    replication:
      username: replicator
      password: CHANGE_ME
```

### Redis Cluster / Sentinel

For multi-region, use Redis Sentinel for automatic failover:

```bash
# On 3 nodes per region:
# /etc/redis/sentinel.conf
sentinel monitor myyoutube redis-primary-ip 6379 2
sentinel down-after-milliseconds myyoutube 5000
sentinel failover-timeout myyoutube 60000
sentinel parallel-syncs myyoutube 1
sentinel auth-pass myyoutube YOUR_REDIS_PASSWORD

# Start sentinel
redis-sentinel /etc/redis/sentinel.conf
```

Application connects via Sentinel-aware ioredis config:

```javascript
// In environment:
// REDIS_URL=redis+sentinel://sentinel1:26379,sentinel2:26379,sentinel3:26379/myyoutube/0
```

### Extraction Worker Fleet

Extraction workers are the most resource-intensive and IP-sensitive component.
Deploy them on separate VPS instances with different IP addresses to avoid
YouTube rate limiting.

**Per worker VPS**: 2 vCPU, 4GB RAM, 50GB SSD. Install Node.js, yt-dlp, ffmpeg.
Run `node dist/extraction-worker.js` via systemd, pointed at the central Redis.

### IP Rotation Strategy

YouTube aggressively rate-limits extraction requests per IP. At scale, you need
IP diversity.

**Option A: Multiple VPS with Different IPs (simplest)**

Deploy extraction workers across multiple VPS providers/regions. Each VPS has a
unique public IP. The BullMQ queue naturally distributes work across all connected
workers.

```
VPS 1 (Hetzner DE)     -> extraction-worker (IP: 1.2.3.4)
VPS 2 (Hetzner FI)     -> extraction-worker (IP: 5.6.7.8)
VPS 3 (OVH FR)         -> extraction-worker (IP: 9.10.11.12)
VPS 4 (Contabo US)     -> extraction-worker (IP: 13.14.15.16)
```

All workers connect to the same Redis instance. BullMQ handles job distribution.
When one IP gets rate-limited, jobs naturally flow to other workers.

**Option B: IPv6 /48 Rotation with ndppd**

If your provider gives you a /48 or /64 IPv6 block, you can rotate through
millions of IPs:

```bash
# 1. Configure the IPv6 block
sudo ip -6 route add local 2001:db8:abcd::/48 dev lo

# 2. Install ndppd for neighbor discovery proxy
sudo apt install -y ndppd
cat > /etc/ndppd.conf << 'EOF'
route-ttl 30000
proxy eth0 {
  router yes
  timeout 500
  ttl 30000
  rule 2001:db8:abcd::/48 {
    static
  }
}
EOF
sudo systemctl enable --now ndppd

# 3. Configure yt-dlp to use random source IPs
# In extraction code or wrapper script:
# yt-dlp --source-address "2001:db8:abcd::$(openssl rand -hex 6 | sed 's/../&:/g;s/:$//')"
```

**Option C: SOCKS Proxy Rotation with Dante**

Run a SOCKS proxy on each extraction VPS, and route yt-dlp through them:

```bash
# On each proxy VPS, install Dante SOCKS server
sudo apt install -y dante-server

# /etc/danted.conf
logoutput: syslog
internal: eth0 port = 1080
external: eth0
socksmethod: none
client pass {
  from: YOUR_WORKER_IP/32 to: 0.0.0.0/0
}
socks pass {
  from: YOUR_WORKER_IP/32 to: 0.0.0.0/0
  protocol: tcp
}

# On extraction workers, rotate proxy per request:
# yt-dlp --proxy socks5://proxy1:1080 ...
# yt-dlp --proxy socks5://proxy2:1080 ...
```

### Multi-node Download Storage

Completed downloads currently use the POSIX filesystem under `data/downloads`.
Keep the download worker and serving web nodes on the same shared filesystem,
or pin download traffic to a node with its corresponding persistent volume.
The worker enforces global byte reservations and free-space watermarks, but it
does not treat an object store as a transparent filesystem.

### CDN Layer

**Option A: Varnish (self-hosted, see deploy/varnish.vcl)**

Place Varnish between nginx and the web app. Cache posters, thumbnails, and
storyboards. Pass through video segments (too large for Varnish).

```
Client -> nginx (TLS) -> Varnish (cache) -> Express app
```

```bash
sudo apt install -y varnish
sudo cp deploy/varnish.vcl /etc/varnish/default.vcl
# Adjust backend address and port
sudo systemctl enable --now varnish
```

**Option B: Cloudflare Cache Rules (managed CDN)**

If using Cloudflare DNS-only mode is not an option, configure page rules:

```
# Cache posters and thumbnails
URL: */api/stream/*/poster
Cache Level: Cache Everything, Edge TTL: 1 day

# Cache storyboards
URL: */api/stream/*/storyboard/*
Cache Level: Cache Everything, Edge TTL: 1 day

# Cache static assets
URL: */public/*
Cache Level: Cache Everything, Edge TTL: 7 days

# Bypass cache for everything else
URL: *
Cache Level: Bypass
```

**Important**: Cloudflare proxy mode (orange cloud) terminates TLS at their edge,
meaning Cloudflare can inspect traffic. If privacy is paramount, use DNS-only
mode and self-host your CDN with Varnish.

---

## Performance regression checks

Run the SQLite benchmark without external services:

```bash
pnpm run benchmark:backend
```

Run the PostgreSQL benchmark against a non-production database URL. It creates
an isolated temporary schema, reports `EXPLAIN (ANALYZE, BUFFERS)` summaries,
enforces p95 budgets, and drops the schema when complete:

```bash
PERFORMANCE_DATABASE_URL=postgres://myyoutube:password@localhost:5432/myyoutube \
  pnpm run benchmark:backend:pg
```

CI runs this benchmark against PostgreSQL 16 with an isolated temporary schema.
The script removes that schema even when a budget fails.

### Real-video staging canary

The fixture benchmark remains the deterministic pull-request gate. Run the
real-video canary against an isolated staging deployment to cover YouTube
extraction, manifest probing, media first byte, the decoded first frame, and
native-player fallback behavior:

```bash
PLAYER_CANARY_BASE_URL=https://staging.example.com \
PLAYER_CANARY_VIDEO_IDS=vod:BaW_jenozKc,live:REPLACE_ID,restricted:REPLACE_ID \
PLAYER_CANARY_METRICS_TOKEN=replace-with-the-staging-metrics-token \
PLAYER_CANARY_REQUIRE_CATEGORIES=1 \
PLAYER_CANARY_REQUIRE_METRICS=1 \
  pnpm run canary:player
```

Every sample uses a new browser context with service workers disabled. For a
true server-cold run, point it at a freshly started staging deployment; the
canary deliberately does not expose a production cache-purge endpoint. It
writes `tmp/player-canary/latest.json` and exits non-zero when the document,
manifest, first-media-byte, first-frame, failure-rate, fallback-rate, or
coverage budgets fail. All thresholds can be overridden with the environment
variables printed by `pnpm run canary:player -- --help`.

For a tap benchmark, add `PLAYER_CANARY_TAP=1` to the command above.
Chromium uses the iPhone 13 profile, taps a card on the playlists page
and waits for the first moving frame. The test leaves autoplay policy in
effect and suppresses synthetic watch-time and player telemetry reports.
Each tap uses a new browser context. The server cache stays intact. Use
the same set of videos across releases and compare the prepared and
unprepared groups separately. Keep failed attempts in the denominator.

Set `PLAYER_CANARY_PAIRED=1` with at least 30 distinct VOD IDs and two
samples per video to measure immediate taps and repeats. This disables
synthetic predictions, leaves the cache intact and spaces distinct video
starts at least 15 seconds apart. The configured delay applies between
pairs. Four consecutive failures or a stream throttle end the run early.
The coverage check requires 30 successful pairs with a fresh lookup
followed by a prepared replay. Check `summary.byOrigin` for fresh lookups,
joins, cached formats, prepared manifests, local files and unknowns.
Each group reports first-frame latency, the percentage strictly under
two seconds including failures in the denominator, heights, blocked
starts, retries, stalls and fallbacks. Use a real iPhone to confirm PWA
behavior. The Chromium profile only simulates the device.

The local `PLAYER_FIXTURES=1` server supports `vod:PLAYERTEST1` as a
repeatable client-only check. Its preparation state is unknown.

The tap test waits 12 seconds between samples and observes three seconds
of playback by default. Set `PLAYER_CANARY_SPACING_MS` and
`PLAYER_CANARY_OBSERVE_MS` to adjust. It fails on a stopped video, any
rebuffer or more than two media retries per sample by default. Use
`PLAYER_CANARY_MAX_REBUFFERS`, `PLAYER_CANARY_MAX_RETRIES`,
`PLAYER_CANARY_MIN_HEIGHT` and `PLAYER_CANARY_MAX_RSS_MIB` for the desired
limits. The memory check requires metrics access. It samples the web
process at sample boundaries and does not measure peak container memory.
The report includes the number of successful starts within two seconds,
the first-frame and buffer percentiles, and decoded heights. Validate
autoplay on physical iPhones separately.

The scheduled `.github/workflows/player-canary.yml` job activates when the
`PLAYER_CANARY_BASE_URL` and `PLAYER_CANARY_VIDEO_IDS` repository variables are
configured. Store `PLAYER_CANARY_METRICS_TOKEN` and, if `/auth/free` is not
available in staging, `PLAYER_CANARY_COOKIE` as repository secrets. Use stable
representative VOD and restricted IDs, and rotate the live ID as broadcasts
end.

Configure and start it with the GitHub CLI after replacing the example values:

```bash
gh variable set PLAYER_CANARY_BASE_URL --body https://staging.example.com
gh variable set PLAYER_CANARY_VIDEO_IDS --body 'vod:BaW_jenozKc,live:REPLACE_ID,restricted:REPLACE_ID'
gh secret set PLAYER_CANARY_METRICS_TOKEN
gh workflow run player-canary.yml
```

For a one-off run, the workflow dispatch form also accepts `base_url`,
`video_ids`, and `samples` inputs without requiring repository variables.

### Livestream soak and device/network matrix

Use the live matrix for the longer stability gate. Its production preset runs
a 30-minute native desktop soak plus five-minute constrained-laptop,
slow-network, lossy-mobile, Firefox, and WebKit samples. Chat fan-out is checked
once through authenticated SSE connections, while the broker regression
separately verifies 100 subscribers share one upstream continuation poll.

```bash
LIVE_CANARY_BASE_URL=https://staging.example.com \
LIVE_CANARY_VIDEO_ID=REPLACE_ACTIVE_LIVE_ID \
LIVE_MATRIX_QUALITY_VIDEO_ID=REPLACE_1080P_LIVE_ID \
LIVE_CANARY_COOKIE='connect.sid=replace-if-required' \
  pnpm run canary:live:matrix
```

The production matrix requires `LIVE_MATRIX_QUALITY_VIDEO_ID` and adds a hard
target-quality scenario that fails if `LIVE_MATRIX_TARGET_HEIGHT` is not
available or cannot remain active. It also requires Chromium, Firefox, WebKit,
a minimum 30-minute primary soak, and five-minute stress samples. Run
`pnpm run canary:live:matrix:smoke` for short configuration checks; smoke mode
may omit the quality source and keeps the same emulation paths without applying
production playback budgets to ten-second samples.

By default, each live canary calls the player's real live-edge action after
manifest discovery and fails when final live latency exceeds 45 seconds. This
keeps a saved DVR position from contaminating a live-startup result. Set
`LIVE_CANARY_START_AT_LIVE_EDGE=false` only for a dedicated DVR/replay test;
`LIVE_CANARY_MAX_LIVE_LATENCY_SECONDS` can tighten the live-edge budget.

The scheduled `.github/workflows/live-performance-canary.yml` workflow is
enabled by `LIVE_CANARY_BASE_URL` and `LIVE_CANARY_VIDEO_ID` repository
variables. Configure `LIVE_MATRIX_QUALITY_VIDEO_ID` with a stable 1080p live
source, and store `LIVE_CANARY_COOKIE` as a repository secret when free staging
authentication is disabled. Before the browser matrix, the job starts a real
Redis service and verifies that two application processes elect one live-chat
producer and both receive the same page. Reports are retained as workflow
artifacts for 30 days.

## Monitoring & Alerting

### Prometheus Metrics

The app exposes `GET /metrics` to loopback clients or callers bearing the
configured `METRICS_TOKEN`. Labels are deliberately bounded; raw video IDs and
upstream CDN hostnames are never metric labels. Key metrics include:

```
# Request latency histogram
http_request_duration_ms{method, route, status}

# Media delivery latency, volume, and disconnects
stream_response_first_byte_seconds{operation}
stream_response_duration_seconds{operation, result, status}
stream_response_bytes_total{operation, result}
stream_responses_total{operation, result="complete|aborted", status}

# RSS queue depth and batch throughput
rss_queue_waiting_jobs
rss_queue_active_jobs
rss_queue_batches_total{result, priority}
rss_queue_batch_size{priority}

# Saved-playlist background refresh pressure
playlist_refresh_queue_depth
playlist_refresh_active
playlist_refresh_jobs_total{result}

# Cache hit rates
cache_requests_total{namespace, result="l1_hit|l2_hit|miss"}

# Extraction pressure
ytdlp_active_jobs
ytdlp_waiting_jobs
ytdlp_admission_total{backend, priority, result}
extraction_queue_jobs{state="active|waiting|prioritized|delayed"}
extraction_queue_admitted_jobs
extraction_queue_admitted_background_jobs
extraction_queue_admission_total{priority, result}

# Offline-download queue pressure
download_queue_jobs{state="active|waiting|prioritized|delayed"}
download_queue_admitted_jobs
download_queue_admission_total{result}
download_storage_bytes{state="stored|free|capacity|reserved"}
download_storage_rejections_total{reason}
download_stale_parts_removed_total

# Status-channel and watch-time write pressure
status_connections_active
status_connection_rejections_total{transport, reason}
watch_time_writes_pending
watch_time_writes_ready
watch_time_writes_active

# PostgreSQL pool and query pressure
database_pool_connections{state}
database_pool_waiting_requests
database_pool_acquire_duration_ms{result}
database_query_duration_ms{backend, result, scope}

# SQLite read-worker pressure and load shedding
sqlite_read_queue_depth
sqlite_read_pending
sqlite_read_queue_wait_ms{operation}
sqlite_read_requests_total{operation, result}

# Distinct-key single-flight pressure
singleflight_active{registry}
singleflight_rejections_total{registry}

# Metric cardinality safety
performance_metric_series
performance_metric_series_dropped_total
```

### Grafana Dashboard Suggestions

1. **Overview**: Request rate, error rate (4xx/5xx), p50/p95/p99 latency
2. **Extraction**: Queue depth, active workers, success rate, avg extraction time
3. **Cache**: L1/L2 hit rates, Redis memory usage, eviction rate
4. **Infrastructure**: CPU/RAM/disk per node, PostgreSQL connections, Redis ops/sec
5. **Bandwidth**: `stream_response_bytes_total`, split by bounded media operation

### Health Check Endpoints

The app exposes `GET /health` for database, Redis/cache, queue, memory,
and uptime diagnostics. Use `GET /health/live` for liveness and
`GET /health/ready` for database-backed readiness. `GET /favicon.ico` remains a
minimal process probe for older Compose deployments.

### Alerting Rules

Configure in Prometheus Alertmanager or Grafana Alerting:

| Alert | Condition | Severity |
|---|---|---|
| Extraction failure rate high | `rate(extraction_requests_total{result!="success"}[5m]) / rate(extraction_requests_total[5m]) > 0.5` | Critical |
| Redis memory high | `redis_memory_used_bytes / redis_memory_max_bytes > 0.8` | Warning |
| PG connection pool exhaustion | `pg_stat_activity_count / pg_settings_max_connections > 0.9` | Critical |
| Web app down | `/health` returns non-200 for > 2 minutes | Critical |
| Local extraction backlog | `ytdlp_waiting_jobs > 50` for > 5 minutes | Warning |
| Distributed extraction queue full | `rate(extraction_queue_admission_total{result=~"full|background_full"}[5m]) > 0` | Warning |
| Download queue full | `rate(download_queue_admission_total{result=~"full|owner_full"}[5m]) > 0` | Warning |
| Download storage admission rejected | `rate(download_storage_rejections_total[5m]) > 0` | Warning |
| Download filesystem safety margin reached | `download_storage_bytes{state="free"} / download_storage_bytes{state="capacity"} < 0.06` | Critical |
| SQLite read overload | `rate(sqlite_read_requests_total{result=~"overloaded|timeout"}[5m]) > 0` for > 5 minutes | Warning |
| Single-flight capacity reached | `rate(singleflight_rejections_total[5m]) > 0` for > 5 minutes | Warning |
| RSS queue backlog | `rss_queue_waiting_jobs > 100` for > 5 minutes | Warning |
| Disk space low | `node_filesystem_avail_bytes / node_filesystem_size_bytes < 0.1` | Critical |
| yt-dlp outdated | No successful extraction in > 1 hour during active usage | Warning |
| TLS certificate expiring | Certificate expires in < 14 days | Warning |

---

## Security Hardening

### Firewall Rules

```bash
# UFW (Ubuntu)
sudo ufw default deny incoming
sudo ufw default allow outgoing

# SSH (restrict to your IP if possible)
sudo ufw allow ssh

# HTTP/HTTPS
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp

# Block everything else from outside
sudo ufw enable

# If using separate database/redis servers, allow only app server IPs:
# On PG server:   sudo ufw allow from APP_SERVER_IP to any port 5432
# On Redis server: sudo ufw allow from APP_SERVER_IP to any port 6379
```

### Fail2ban for SSH

```bash
sudo apt install -y fail2ban

cat > /etc/fail2ban/jail.local << 'EOF'
[sshd]
enabled = true
port = ssh
filter = sshd
logpath = /var/log/auth.log
maxretry = 3
bantime = 3600
findtime = 600
EOF

sudo systemctl enable --now fail2ban
```

### Database Access Restrictions

**PostgreSQL**:

```bash
# /etc/postgresql/16/main/pg_hba.conf
# Only allow connections from app servers
host    myyoutube    myyoutube    APP_SERVER_IP/32    scram-sha-256
host    all          all          0.0.0.0/0           reject
```

**SQLite**: Already restricted by filesystem permissions. Ensure only the
`myyoutube` user can read/write `/opt/myyoutube/app/data/`.

### Redis Security

```bash
# /etc/redis/redis.conf
bind 127.0.0.1  # Or specific internal IP
requirepass YOUR_STRONG_REDIS_PASSWORD
rename-command FLUSHDB ""
rename-command FLUSHALL ""
rename-command DEBUG ""
rename-command CONFIG "CONFIG_a8f3b2d1"  # Obfuscate dangerous commands
```

Update `REDIS_URL` to include the password:

```
REDIS_URL=redis://:YOUR_STRONG_REDIS_PASSWORD@localhost:6379
```

### Reviewed yt-dlp Updates

yt-dlp needs frequent updates as YouTube changes its API, but mutating a running
container or host binary bypasses CI and makes rollback nondeterministic. Update
`YT_DLP_VERSION` and `YT_DLP_SHA256` in the Dockerfile (and the matching Ansible
variables for systemd installations), verify the checksum from the upstream
release, and publish a normal reviewed release. Do not run `yt-dlp -U` from cron
in production.

### Additional Hardening

- **Disable root SSH**: `PermitRootLogin no` in `/etc/ssh/sshd_config`
- **Use SSH keys only**: `PasswordAuthentication no`
- **Keep OS updated**: `sudo unattended-upgrades` or regular `apt upgrade`
- **Restrict outbound**: If possible, limit outbound connections from the web
  server to only YouTube IPs (impractical due to CDN diversity, but consider
  for the database/Redis servers)
- **Audit logging**: Enable `auditd` for compliance-sensitive deployments

---

## Maintenance

### Restarts

```bash
# A single machine/process has a brief interruption during restart.
sudo systemctl restart myyoutube

# Production Docker releases are health-gated by the release controller.
deploy/production-release.sh deploy
```

### Database Migrations

`pnpm start` runs one migration child before it forks web workers. Docker Compose
uses the dedicated `migrate` service and starts web/background workers only
after it succeeds. Standalone processes still auto-migrate unless
`SKIP_DATABASE_MIGRATIONS=1` is set after an external migration job.

### Disk Cleanup

```bash
# Remove old extraction cache (data/downloads for local storage)
find /opt/myyoutube/app/data/downloads -type f -mtime +7 -delete

# Clean old backups
find /opt/myyoutube/backups -name "*.gz" -mtime +30 -delete
find /opt/myyoutube/backups -name "*.db" -mtime +30 -delete
```
