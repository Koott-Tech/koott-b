# koott-b as one image (story 1.2). The API, the worker and the one-off tasks are the same
# image with another command:
#
#   docker build --build-arg GIT_COMMIT=$(git rev-parse HEAD) -t koott-b .
#
#   API         node server.js                 health: node scripts/healthcheck.js api
#   worker      node worker.js                 health: node scripts/healthcheck.js worker
#   migrations  node scripts/migrate.js        one-off; its exit code says whether it worked
#   a new server  node scripts/bootstrap-database.js   one-off, once, before the migrations
#   prices      node scripts/list-missing-prices.js    one-off, only reads; exit 1 means that
#                                              something on sale has no price, not a crash
#   one job     node worker.js --run <name>    one-off. Until story 7.3 is in, stop the worker
#                                              before `node worker.js --run booking-sweeper`,
#                                              because beside a busy worker it can send a client
#                                              the same message twice
#
# - Settings come from the environment only (config/env.js). None is in the image, except
#   NODE_ENV=production, with which koott-b does not start until KOOTT_ENV is set.
# - Runs as uid 1000 and needs no writable disk at all: use --read-only (ECS:
#   readonlyRootFilesystem).
# - Run it with an init process (docker run --init; ECS: initProcessEnabled). node handles SIGTERM
#   itself (utils/shutdown.js), but as process 1 it does not hear one that comes before it listens
#   for it: about 100 ms after the start at 0.25 CPU, longer when slower. The container would then
#   run on until it is killed. Allow it 30 seconds to stop (the ECS default).
# - What goes in is the allow-list in .dockerignore. `npm run check:image -- <image>` checks it.
#
# To move to a newer Node: change the tag and the digest together. The digest is the
# multi-platform one (docker buildx imagetools inspect node:<tag>), and nothing below names a
# platform. Built and checked for arm64 only so far (December 2026, on a Mac): amd64 is not tried.
FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS base
WORKDIR /app

FROM base AS deps
COPY package.json package-lock.json ./
# No package koott-b runs needs an install script, so none may run.
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM base
ENV NODE_ENV=production
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# Last, so a new commit rebuilds only this. /health shows its first 7 characters.
ARG GIT_COMMIT=""
ENV GIT_COMMIT=$GIT_COMMIT
LABEL org.opencontainers.image.revision=$GIT_COMMIT
USER 1000:1000
EXPOSE 5001
STOPSIGNAL SIGTERM
# The base image starts through a shell script; an empty entrypoint runs node directly.
ENTRYPOINT []
CMD ["node", "server.js"]
