# Charles

*Working name.* A local-first knowledge layer for large software estates.

Charles ingests everything a project knows outside its code (Confluence, Jira, pull requests and
review threads, commits, documents, diagrams, recordings, notes and decisions) and turns it into one
time-aware knowledge graph in its own Neo4j, with vectors and full-text. Coding agents query it over a
per-project MCP server and get **ranked, cited evidence**, never LLM summaries. It pairs with a code
graph (such as Cerebro) through MCP, so an agent can go from a method to the PR, ticket, design page
and decision behind it.

- Runs entirely on your machine. Models run locally (EmbeddingGemma 2, Qwen3-Reranker, an NLI
  cross-encoder for fact checks, Whisper, Docling, a small vision model through Ollama).
- What was decided is left to the agent: it gets a dated timeline of every version of what the
  project wrote, plus decisions people recorded, and judges what holds.
- First ingestion once, then only differences. A finished ingestion can be shared as a snapshot.
- Organization → Project → Source → Artifact → Segment; one API key per project.

Status, decisions and the full plan: [`NORTHSTAR.md`](NORTHSTAR.md). Working on the code:
[`CLAUDE.md`](CLAUDE.md).

## Run it on your Mac

**[docs/local-setup.md](docs/local-setup.md)** goes step by step from a fresh Mac to a running server
with your first Jira, Confluence and Git sources, and covers backups, the master key, updating after a
`git pull`, running beside the code graph and troubleshooting. Your data lives in `~/.knowledge-layer`,
outside the repository, so no amount of work in the repository touches it.

The short version:

```bash
pnpm install && pnpm build
cp .env.example .env              # set KG_NEO4J_PASSWORD; kg and docker compose both read it
docker compose up -d neo4j        # own Neo4j on bolt://localhost:7688, data in ~/.knowledge-layer/neo4j
pnpm cli init                     # data folder and master key
pnpm cli serve                    # http://127.0.0.1:8790/ (start the worker and Ollama first)
```

### From the published image

**[docs/docker.md](docs/docker.md)** runs the server from `ghcr.io/shubhamcodess/knowledge-layer` with
`deploy/docker-compose.yml`: no checkout or build, the same data folder, the models still native.
`scripts/publish-image.sh` builds and pushes a new image from the Mac.

## Running models on a Mac

Docker on macOS has no Metal GPU, so models run natively:

- **Ollama** for the vision model (`ollama pull gemma4:e4b`).
- **Perception worker** (`workers/perception`, Python) for embeddings, reranking, the NLI verifier,
  Docling and Whisper, using MLX and Apple's MPS backend.
- Optionally **llama.cpp** `llama-server --rerank` for a GGUF reranker.

## Sharing with a team

By default (`KG_MODE=local`) the server listens only on this machine. For a shared server, set
`KG_MODE=central`, put TLS in front, and give each API key the principals it may see
(`kg key create … --principal user:<id> --principal group:<name>`); content restricted at the source
is then shown only to keys that hold a matching principal. For very large projects, vectors can move
to Qdrant: `docker compose --profile qdrant up -d qdrant` and `KG_VECTOR_BACKEND=qdrant`.

## Admin API and the docs page

`kg serve` serves the REST API, the MCP endpoint and a plain docs page at
`http://127.0.0.1:8790/api/v1/docs` (the OpenAPI document is at `/api/v1/openapi.json`). The admin routes
(`/api/v1/admin/...`: organizations, projects, keys, the code-graph pairing, credentials, snapshots) take
the operator token, `KG_ADMIN_TOKEN` (at least 24 characters, e.g. `openssl rand -hex 24`). Without it, a
local server on a loopback address lets requests from this machine act as the operator; a central server
needs it. The operator can call any project route by naming the project with the `x-kg-project` header.
Behind a proxy, set `KG_PUBLIC_URL` so MCP sign-ins come back to the right address.

## Web app

`pnpm build` also builds the web app (`packages/web`), and `kg serve` then serves it at
`http://127.0.0.1:8790/` on the same port as the API. Sign in with the operator token, or with a project key to
work in one project; a local server with no `KG_ADMIN_TOKEN` opens straight away for this machine. To look at
it without any data or models, run it on sample data:

```bash
pnpm install
pnpm build
pnpm --filter @kg/web demo        # http://127.0.0.1:8790/, sample organizations, sources and jobs
```

For work on the app itself, run the demo (or `kg serve`) and `pnpm --filter @kg/web dev` side by side; Vite
serves on `http://localhost:5173/` and passes API calls to port 8790. After changing a route, run
`pnpm --filter @kg/web gen:api` to refresh the app's API types. The look comes from `design/`, the same design
system as the code graph's UI.

## Licence

Apache 2.0. See [`LICENSE`](LICENSE).
