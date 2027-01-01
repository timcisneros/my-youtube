# Asset build stage — shared by the application and the lightweight edge image.
FROM node:22-alpine AS builder
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
ENV YOUTUBE_DL_SKIP_DOWNLOAD=1 \
    YOUTUBE_DL_SKIP_PYTHON_CHECK=1
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm run build

# Application build stage — extraction tools and production-only dependencies
# are unnecessary when Compose builds only the edge target.
FROM builder AS app-builder
ARG YT_DLP_VERSION=2026.12.12
ARG YT_DLP_SHA256=64dc23fcd1838b1c085d20b4e60c63add7d8847f93348f58f28dc91ddf9a07cf
RUN apk add --no-cache python3 ffmpeg curl && \
    curl --fail --location --show-error \
      "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp" \
      --output /tmp/yt-dlp && \
    echo "${YT_DLP_SHA256}  /tmp/yt-dlp" | sha256sum -c - && \
    python3 -m zipfile -e /tmp/yt-dlp /opt/yt-dlp && \
    python3 -m compileall -q /opt/yt-dlp && \
    rm /tmp/yt-dlp && \
    printf '%s\n' '#!/bin/sh' \
      'if [ "${MY_YOUTUBE_YTDLP_MANAGED_PGROUP:-}" = 1 ]; then' \
      '  exec python3 /opt/yt-dlp "$@"' \
      'fi' \
      'exec tini -s -g -- python3 /opt/yt-dlp "$@"' > /usr/local/bin/yt-dlp && \
    chmod +x /usr/local/bin/yt-dlp
RUN pnpm prune --prod

# Edge stage — serve the exact runtime assets produced by the application build.
# Keeping this in the same multi-stage build prevents Nginx and Node from
# publishing different hashes during a rolling deployment.
FROM nginx:1.27-alpine AS edge
COPY deploy/nginx-compose.conf /etc/nginx/nginx.conf
COPY --from=builder /app/public /srv/my-youtube/public

# Production stage
FROM node:22-alpine AS app
# yt-dlp's requests handler pools HTTPS connections within each lookup.
RUN apk add --no-cache python3 py3-requests ffmpeg tini curl
COPY --from=app-builder /opt/yt-dlp /opt/yt-dlp
COPY --from=app-builder /usr/local/bin/yt-dlp /usr/local/bin/yt-dlp
COPY scripts/yt-dlp-launcher.py /opt/yt-dlp/__main__.py
COPY scripts/playback-runtime.cjs /opt/yt-dlp/
WORKDIR /app
COPY --from=app-builder /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=app-builder /app/node_modules ./node_modules
COPY --from=app-builder /app/dist ./dist
COPY --from=app-builder /app/public ./public
COPY --from=app-builder /app/views ./views
# Don't run as root
RUN addgroup -S myyt && adduser -S myyt -G myyt && \
    mkdir -p /app/data /home/myyt/.cache/yt-dlp && chown -R myyt:myyt /app/data /home/myyt/.cache
USER myyt
EXPOSE 3000
# Use tini as init for proper signal handling
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/cluster.js"]
