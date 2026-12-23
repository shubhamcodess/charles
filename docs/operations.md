# Operating Charles

Models on a Mac, sharing one server with a team, the admin API and the web app. Moved here unchanged from the README.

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

