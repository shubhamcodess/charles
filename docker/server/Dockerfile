# The server image: REST API, MCP endpoint, job runner and web app (`kg serve`).
#   docker build -f docker/server/Dockerfile -t knowledge-layer .
# Models stay outside: the perception worker and Ollama run natively on the Mac (Docker on macOS has no
# Metal GPU), and the server reaches them at host.docker.internal. See docs/docker.md.
#
# The build stage runs on the builder's own platform: everything it makes (JavaScript, the web bundle) is
# the same on every CPU, so a multi-platform build compiles once and only the small runtime stage is per CPU.

FROM --platform=$BUILDPLATFORM node:22.12-bookworm-slim AS build
ENV CI=true
# npm, not corepack: the corepack bundled with Node 22.12 rejects current npm registry signatures.
RUN npm install -g pnpm@10.28.0
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json tsconfig.build.json ./
COPY packages packages
# eval is part of the TypeScript project (tsc -b); its corpora are left out by .dockerignore.
COPY eval eval
# The web app imports the design tokens and the agent skill from the repository root.
COPY design/tokens.css design/tokens.css
COPY skills skills
RUN pnpm install --frozen-lockfile
RUN pnpm build
# A self-contained copy of the CLI with its production dependencies (workspace packages as their dist/).
RUN pnpm --filter @kg/cli deploy --prod --legacy /out

FROM node:22.12-bookworm-slim
# git: Git sources mirror repositories with the git command line. tini: forwards signals so Ctrl+C and
# `docker compose stop` shut the server down cleanly.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tini \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY --from=build --chown=node:node /out ./
COPY --chown=node:node packs ./packs
COPY --chown=node:node skills ./skills
COPY --chown=node:node models ./models
COPY --chown=node:node docker/server/entrypoint.sh /usr/local/bin/kg-start
RUN ln -s /app/dist/main.js /usr/local/bin/kg && chmod +x /app/dist/main.js /usr/local/bin/kg-start
USER node
# Listen on every container interface; Compose publishes the port on the host's loopback only, which is
# what KG_HTTP_PUBLISHED_ON_LOOPBACK promises (D-122). Change both together, never one.
ENV NODE_ENV=production \
    KG_PACKS_DIR=/app/packs \
    KG_HTTP_HOST=0.0.0.0 \
    KG_HTTP_PORT=8790 \
    KG_HTTP_PUBLISHED_ON_LOOPBACK=true \
    KG_WORKER_URL=http://host.docker.internal:8765 \
    KG_OLLAMA_URL=http://host.docker.internal:11434
EXPOSE 8790
ENTRYPOINT ["tini", "--", "kg-start"]
