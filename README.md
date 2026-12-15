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

## Quick start (development)

```bash
pnpm install
pnpm test
docker compose up -d neo4j        # own Neo4j on bolt://localhost:7688
cp .env.example .env              # set KG_NEO4J_PASSWORD and KG_MASTER_KEY
```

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

## Licence

Apache 2.0. See [`LICENSE`](LICENSE).
