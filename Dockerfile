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
ARG YT_DLP_VERSION=2026.08.19
ARG YT_DLP_SHA256=1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6
RUN apk add --no-cache python3 ffmpeg curl && \
    curl --fail --location --show-error \
      "https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}/yt-dlp" \
      --output /usr/local/bin/yt-dlp && \
    echo "${YT_DLP_SHA256}  /usr/local/bin/yt-dlp" | sha256sum -c - && \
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
RUN apk add --no-cache python3 ffmpeg tini curl
COPY --from=app-builder /usr/local/bin/yt-dlp /usr/local/bin/yt-dlp
WORKDIR /app
COPY --from=app-builder /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=app-builder /app/node_modules ./node_modules
COPY --from=app-builder /app/dist ./dist
COPY --from=app-builder /app/public ./public
COPY --from=app-builder /app/views ./views
# Don't run as root
RUN addgroup -S myyt && adduser -S myyt -G myyt && \
    mkdir -p /app/data && chown -R myyt:myyt /app/data
USER myyt
EXPOSE 3000
# Use tini as init for proper signal handling
ENTRYPOINT ["tini", "--"]
CMD ["node", "dist/cluster.js"]
