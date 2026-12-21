# syntax=docker/dockerfile:1.12
# The `catodi-requests` image (servers/requests/spec.md): the request service, CRP over HTTP on port 8780, in front of
# the Radarr, Sonarr or Tidarr instances its mounted config file names (/config/requests.yaml). One image for both
# household services (requests-arr, requests-tidarr): the config decides. Build from the repo root:
# docker buildx build -f servers/requests/Dockerfile -t catodi-requests .
ARG BUN_IMAGE=oven/bun:1.4.5-alpine

FROM ${BUN_IMAGE} AS bundle
WORKDIR /src
ENV BUN_INSTALL_CACHE_DIR=/bun-cache
COPY . .
RUN --mount=type=cache,target=/bun-cache bun install --frozen-lockfile --production --filter @catodi/requests-service
RUN bun build --target=bun --minify-syntax --sourcemap=linked --outdir /out servers/requests/main.ts

FROM ${BUN_IMAGE}
COPY --from=bundle /out /app
ARG CATODI_BUILD=dev
ENV NODE_ENV=production CATODI_BUILD=$CATODI_BUILD
WORKDIR /app
USER bun
EXPOSE 8780
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s \
  CMD wget -qO- http://127.0.0.1:8780/health >/dev/null || exit 1
CMD ["bun", "main.js"]
