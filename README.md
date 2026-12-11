# Charles

*Working name.* A local-first knowledge layer for large software estates.

Charles ingests everything a project knows outside its code (Confluence, Jira, pull requests and
review threads, commits, documents, diagrams, recordings, notes and decisions) and turns it into one
time-aware knowledge graph in its own Neo4j, with vectors and full-text. Coding agents query it over a
per-project MCP server and get **ranked, cited evidence**, never LLM summaries. It pairs with a code
graph (such as Cerebro) through MCP, so an agent can go from a method to the PR, ticket, design page
and decision behind it.

- Runs entirely on your machine. Models run locally (EmbeddingGemma 2, Qwen3-Reranker, MediaPipe
  Decision Maker, Whisper, Docling, a small vision model through Ollama).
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

- **Ollama** for the vision and extraction model (`ollama pull gemma4:e4b`).
- **Perception worker** (`workers/perception`, Python) for embeddings, Docling, Whisper and decision
  models, using Apple's MPS backend.
- Optionally **llama.cpp** `llama-server --rerank` for a GGUF reranker.

## Licence

Apache 2.0. See [`LICENSE`](LICENSE).
