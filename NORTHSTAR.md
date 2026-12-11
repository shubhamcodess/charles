# NORTHSTAR

The single source of truth for this repository: what we are building, every decision taken and why,
the architecture, the phase-by-phase plan with its checklists, and the change log.

**Rules for anyone (human or agent) working here**

1. Read this file before you change anything. Read `CLAUDE.md` for how to work.
2. When you finish a checklist item, tick it here **in the same commit** as the work.
3. When you take a decision that a later contributor would otherwise have to rediscover, add it to the
   decision ledger (§3) with the next free number. Never delete a decision: supersede it.
4. Add one line to the change log (§9) per meaningful commit or batch.
5. If reality differs from this file, fix this file first.

Working name: **Charles** (repository and docs only, see D-004). Licence: Apache 2.0.

---

## 1. What this is

A local-first, open-source knowledge layer for large software estates. It ingests everything a
project knows **outside** its code (Confluence, Jira, pull requests and review threads, commits,
documents, diagrams, recordings, notes, decisions) plus symbol cards for the code itself, and turns
it into one time-aware knowledge graph with vectors and full-text in a single Neo4j. It serves that
graph to coding agents over a project-scoped MCP server that returns **ranked, cited evidence**,
never LLM summaries.

It is a separate product from the code-graph engine (Cerebro). The two meet in exactly two places:
one combined agent skill (`skills/code-and-knowledge/SKILL.md`), and an optional pairing in which a
project here stores the code-graph project's MCP address and key so it can read code names and check
claims against code.

Hierarchy: **Organization → Project → Source → Artifact (versioned) → Segment**, with entities,
code references, decisions, claims, verifications and conventions on top. One API key per project.

Design source: the plan doc "Knowledge layer for Cerebro: implementation plan" (Claude Doc, Dec 11
2026). This file supersedes it wherever they differ.

## 2. Status at a glance

| Phase | Name | State |
|---|---|---|
| 0 | Spikes and the yardstick | Harness built; laptop measurements pending (needs the Mac) |
| 1 | MVP, text only | In progress |
| 2 | Decision ledger and interview channel | Not started |
| 3 | Verification and agentic retrieval | Not started |
| 4 | Images, then audio and video | Not started |
| 5 | Scale and team use | Not started |
| 6 | User interface | Blocked on design references from Shubham |

## 3. Decision ledger

Format: **ID · date · decision** — reason. Superseded entries stay, marked ~~struck~~ with a pointer.

### Product

- **D-001 · 2026-12-11 · Separate product, repository and Neo4j from the code-graph engine.** Each
  product scales, upgrades and backs up on its own, and this one can be open-sourced alone. No shared
  database. (Shubham)
- **D-002 · 2026-12-11 · No bulk LLM summarization.** Index raw segments with provenance and rank
  them with embeddings, a cross-encoder reranker and small decision models. A local LLM runs only on
  small, high-signal inputs (decision candidates, image and diagram descriptions). Lesson from the
  removed summarization layer in the code-graph engine: too slow, too costly, unverifiable.
- **D-003 · 2026-12-11 · The coding agent is the agentic part.** We return evidence packs, verdicts
  and explicit gaps; the agent loops across both MCP servers using one combined skill. No chat model
  at query time.
- **D-004 · 2026-12-11 · Working name "Charles", only in the repository name and docs.** No module,
  package, type, CLI command, env var or log line carries a product name, so a rename touches only
  docs. Packages are `@kg/*`, the CLI is `kg`, env vars are `KG_*`. (Shubham; replaces "Destiny"
  and "Lore".)
- **D-005 · 2026-12-11 · Apache 2.0.** (Shubham)
- **D-006 · 2026-12-11 · Everything runs and stays on the user's machine** (MacBook Pro M4 Pro,
  48 GB). No network at runtime except to configured sources. The only way data leaves is a snapshot
  the user chooses to share. (Shubham)
- **D-007 · 2026-12-11 · First ingestion once, then only differences.** Cursors per source and
  content hashes per segment; a snapshot of a finished ingestion can be imported elsewhere and synced
  incrementally from there. (Shubham)
- **D-008 · 2026-12-11 · UI is the last phase (6)** and waits for Shubham's design references. The
  core exposes an HTTP API that the UI will use.

### Stack

- **D-010 · 2026-12-11 · TypeScript (strict, ESM) on Node ≥ 22.12, pnpm workspaces.** Nothing here
  parses Java; the MCP SDK, the Neo4j driver and Ollama clients are first-class in TypeScript, and
  open models write TypeScript well. Plan said Node 24 LTS; the code runs on 22 (this build
  environment) and 24. `engines` says `>=22.12`.
- **D-011 · 2026-12-11 · Model inference only in a small stateless Python worker**
  (`workers/perception`): Docling, Whisper, diarization, MediaPipe Decision Maker, EmbeddingGemma 2,
  OCR, keyframes. Those libraries exist only in Python. TypeScript calls it over HTTP, so it stays
  replaceable. Vision and extraction models run in Ollama; GGUF rerankers can run in llama.cpp.
- **D-012 · 2026-12-11 · Packages export `src` under a `kg-source` condition** (`exports["."]["kg-source"]`; renamed from `source` because some npm packages ship their own `source` condition and Vitest then tried to load their raw TypeScript).
  Vitest, tsx and `tsc` (`customConditions`) resolve workspace packages straight from TypeScript
  sources, so tests and the CLI need no build step; `dist` is for publishing.
- **D-013 · 2026-12-11 · Vitest for tests; Neo4j tests opt-in** via `KG_TEST_NEO4J_URI`. Every store
  behaviour lives in one contract suite (`packages/store/test/contract.ts`) that runs against the
  memory adapter always and against Neo4j when available.
- **D-014 · 2026-12-11 · Neo4j image pinned to `neo4j:2025.10-community`** (what the contract tests
  ran against). The plan's "rescored binary vector index, default since 2026.09" must be confirmed on
  a newer image in Phase 0 before bumping. Compose maps it to ports 7688/7475 so it can sit beside the
  code-graph Neo4j on 7687.
- **D-015 · 2026-12-11 · Models run natively on macOS, not in Docker.** Docker on macOS has no Metal
  GPU. Compose runs only Neo4j.

### Data model and storage

- **D-020 · 2026-12-11 · Every Neo4j domain node carries `:Item` + its own label**, a unique `id`,
  `projectId`, the whole object as JSON in `doc`, and copies of the scalars it is filtered by. Links
  are real relationships between `:Item` nodes with the link JSON in `r.doc`. Reason: one generic,
  tested adapter instead of a hand-mapped schema per type; filter semantics live in one TypeScript
  function (`segmentMatches`) shared by both adapters.
- **D-021 · 2026-12-11 · One vector property and index per model+dimension**
  (`seg_vec_<model>_<dims>`), with an `:EmbeddingModel` node recording the real model id. Two models
  never share an index; a model change re-embeds into a new index in the background.
- **D-022 · 2026-12-11 · Bitemporal everything.** Segments and decisions carry `validFrom/validTo`
  (true in the world) and `recordedAt/recordEnd` (when we learned / retracted it). `FOREVER` =
  `9999-12-31T23:59:59.999Z`. Queries take `asOf`; nothing is deleted except by purging a source.
- **D-023 · 2026-12-11 · Link to code by stable symbol key**
  `{repo}::{kind}::{fqn}[::{member}({params})]`, i.e. the code-graph node id minus its scan-job
  prefix, plus the repo. Computable from a node id with no network call.
- **D-024 · 2026-12-11 · Credentials are AES-256-GCM encrypted with `KG_MASTER_KEY`**; API keys are
  stored as SHA-256 hashes only, prefix `kgp_`. Snapshots never contain credentials or keys.
- **D-025 · 2026-12-11 · Deterministic fakes for every model port** (`@kg/inference` `fakes.ts`):
  hashing embedder, lexical reranker, cue-based decision model, subtitle transcriber, sidecar vision
  and media, rule extractor. The whole system runs and is tested without weights; quality numbers only
  come from real-model runs on the Mac.

### Access to sources

- **D-030 · 2026-12-11 · Atlassian has three interchangeable routes per source:** REST token (Cloud:
  email + API token; Data Center: PAT), MCP with SSO sign-in (OAuth flow, refresh token stored
  encrypted), and export upload (zip of HTML/Word or CSV/XML). A source can switch routes without
  losing what it ingested. Content read through a partial route gets lower authority and records
  which fields were missing. (Shubham: Cloud vs Data Center unknown; some enterprises allow only MCP.)
- **D-031 · 2026-12-11 · GitHub is github.com with a user-supplied fine-grained read-only PAT**
  (contents, pull requests, metadata). Own bare mirrors under the data dir. (Shubham)
- **D-032 · 2026-12-11 · Meetings are mostly English with some Hindi**, so Whisper large-v3-turbo
  with VAD, not Parakeet. (Shubham)
- **D-033 · 2026-12-11 · The interview channel is open to any developer or maintainer:** text,
  attachments, links, exports and recorded audio. Every entry keeps its author. (Shubham)

## 4. Architecture

```
            sources                                   agents (Claude Code, etc.)
 git · GitHub PRs · Confluence · Jira ·                       │  MCP (per-project key)
 folders · uploads · interview channel                         ▼
        │                                         ┌─────────────────────────┐
        ▼                                         │ mcp-server   http-api   │
 connectors ─► pipeline: normalize → segment →    │   ranking · ledger      │
   (access      enrich → embed → link → write     └──────────┬──────────────┘
    routes)              │                                    │
                         ▼                                    ▼
                 store (KnowledgeStore port) ◄──────── Neo4j (graph + vectors + full-text)
                         ▲
 inference ports ── HTTP ──► perception worker (Python) · Ollama · llama.cpp
 linking ── code-graph port ──► code-graph MCP server (optional pairing)
```

### Packages

| Package | Role |
|---|---|
| `@kg/core` | Domain types, ids, bitemporal helpers, symbol keys, authority and decay defaults, text helpers |
| `@kg/config` | Settings from `KG_*` env, data-dir layout, `SecretBox` (AES-256-GCM), API-key generation |
| `@kg/inference` | Model ports, HTTP clients (worker, Ollama, llama.cpp), native converters, fakes, model registry |
| `@kg/store` | `KnowledgeStore` port, memory adapter, Neo4j adapter, shared filter semantics |
| `@kg/linking` | Lexicon (Aho-Corasick), git chain, structural spread, code-graph port and adapters |
| `@kg/connectors` | Connector interface; git, GitHub, Confluence, Jira, folder, export, channel |
| `@kg/pipeline` | Segmenting, redaction, embedding, linking, writing; incremental sync; job queue |
| `@kg/ranking` | Query understanding, hybrid recall, RRF, rerank, priors, check-and-retry, packing |
| `@kg/ledger` | Decision candidates, extraction, supersession, claims, verification, conventions |
| `@kg/snapshot` | Project export/import with model-version checks |
| `@kg/mcp-server` | MCP tools, key auth and scopes, project scoping, content wrapping |
| `@kg/http-api` | REST for ingestion, channel and admin (the UI's backend later) |
| `@kg/cli` | `kg` command line |
| `eval/` | Public-corpus harness, golden questions, metrics |
| `workers/perception` | Python model worker |

Package dependencies only point "down": core ← config ← inference/store ← linking ← connectors/pipeline
← ranking/ledger ← snapshot/mcp-server/http-api ← cli.

### Ranking pipeline (target)

1. Understand the query without an LLM: lexicon match for names, Decision-Maker intent choice, time words → `asOf`/history.
2. Recall ~200 in parallel: full-text, vectors, graph expansion from anchors, current decisions in scope. Merge with RRF.
3. Rerank top 50 (Qwen3-Reranker; visual candidates to Qwen3-VL-Reranker).
4. Priors (stored, refreshed by events): freshness decay per kind, status, authority, proximity, popularity, duplicates.
5. Score = weighted rerank + weighted priors (hand weights; LambdaMART after ~500 judged queries).
6. Check-and-retry: Decision-Maker relevance gate; one widened retry; else `insufficient` with what was tried.
7. Pack: MMR across artifacts, neighbours, token budget, citations, score breakdown, `needsVerification`.

## 5. Phase plan

Tick items as they land (`- [x]`). Items marked **(Mac)** need real models or the user's machine and
cannot be completed in the cloud build environment; their code paths are built and tested with fakes.

### Phase 0 — Spikes and the yardstick

- [ ] Evaluation harness: corpus loader, golden-question format, metrics (recall@k, nDCG@10, MRR, freshness violations, tokens, latency), ablations
- [ ] Seed golden set on a synthetic estate (checked into `eval/`), runnable in CI with fakes
- [ ] Public corpus importer for Apache Kafka (code, KIPs, Jira, PRs) **(network to those sites)**
- [ ] 50–100 hand-written Kafka questions with labelled answers **(human)**
- [ ] Benchmark script: embed speed at 768/256, reranker latency on 50 pairs, Docling pages/min, Neo4j vector build for 100K segments
- [ ] Run the benchmark on the M4 Pro and record numbers in §6 **(Mac)**
- [ ] Confirm rescored binary vector index on a newer Neo4j image **(Mac)**
- [ ] Sign in to an Atlassian MCP server and list its real tools **(Mac, needs an Atlassian account)**

### Phase 1 — MVP, text only

- [x] Repository skeleton, CLAUDE.md, NORTHSTAR.md, licence, compose, env example
- [x] Domain model with bitemporal fields and symbol keys (`@kg/core`)
- [x] Settings, data-dir layout, encrypted credentials, hashed API keys (`@kg/config`)
- [x] Model ports, HTTP clients, native converters, fakes, model registry (`@kg/inference`)
- [x] `KnowledgeStore` port; memory and Neo4j adapters; contract suite green on both (`@kg/store`)
- [ ] Organizations, projects, API keys with scopes; optional code-graph pairing
- [ ] Segmenter (structure-first, 200–500 tokens, title + heading prefix) and secret redaction
- [ ] Pipeline: normalize → segment → enrich → embed → link → write, idempotent by content hash
- [ ] Incremental sync: cursors per source, segment diff, tombstones, `PREVIOUS_VERSION`
- [ ] Job queue with resource governor (one heavy job at a time, interactive first, backfill newest first)
- [ ] Connector: git (own bare mirror, commits as segments, Markdown/ADRs in the tree)
- [ ] Connector: GitHub PRs and review threads via REST with a PAT
- [ ] Connector: local folder (Markdown/HTML/text natively; PDF/Word/PowerPoint/Excel via Docling worker)
- [ ] Connector: Confluence via REST token (Cloud and Data Center)
- [ ] Connector: Jira via REST token (JQL with `updated >=` cursor, comments, changelog → timeline)
- [ ] Connector: Confluence/Jira via MCP with SSO sign-in (OAuth flow, encrypted refresh token, partial-field marking)
- [ ] Connector: Confluence/Jira export upload (HTML/Word zip, CSV/XML), versions by page id
- [ ] Source packs in `packs/` (Jira fields, Confluence templates, commit conventions, ticket keys)
- [ ] Linking: lexicon from the code-graph MCP server or from git trees; Aho-Corasick across case styles
- [ ] Linking: git chain (ticket keys in commits/branches/PRs, diff hunks → methods, review comments → code)
- [ ] Ranking: hybrid recall + RRF, rerank, freshness and authority priors, packing with citations
- [ ] MCP server: `ask_context`, `search_knowledge`, `context_for_code`, `read_artifact`, `ingest_status`, `knowledge_overview`; key auth; content wrapping
- [ ] HTTP API for sources, sync, keys and admin
- [ ] CLI `kg`: init, org/project/key admin, add-source, sync, ask, serve
- [ ] Combined skill v1 (`skills/code-and-knowledge/SKILL.md`)
- [ ] Perception worker v1: `/embed`, `/rerank`, `/convert`, `/decide/*`, `/health` with fake backends in tests
- [ ] Exit test on the harness: beats BM25-only and vector-only on nDCG@10 and recall@20 (fakes in CI; real numbers **(Mac)**)
- [ ] Exit test: 200-link audit ≥ 0.9 precision for lexicon and git chain **(human + real data)**
- [ ] Exit test: p95 `ask_context` < 3 s **(Mac)**
- [ ] Exit test: second sync after a few edits touches only changed segments

### Phase 2 — Decision ledger and interview channel

- [ ] Decision candidate detection (Decision Maker yes/no + pack hints)
- [ ] Targeted extraction with a fixed schema (Ollama); scope resolved against the lexicon
- [ ] Supersession: overlapping scope + similarity → three-way check → auto-apply or ask
- [ ] Bitemporal decision history, reverts
- [ ] Interview channel API + CLI: text, attachments, links, exports, recorded audio (transcribed locally)
- [ ] Gap questions generated from the ledger, answered in the channel, confirmed answers become decisions
- [ ] MCP tools: `record`, `decisions`, `history`, `conventions`
- [ ] Exit test: on 30 seeded decision chains the current decision ranks first ≥ 90%; no superseded decision returned as current

### Phase 3 — Verification and agentic retrieval

- [ ] Claim extraction from relational statements about code entities
- [ ] Structural checks against the paired code graph (exists, calls, publishes, config, routes)
- [ ] Behavioural pre-check (three-way) with code read from the code graph
- [ ] Verification cache per claim and commit; feeds priors; staleness signals
- [ ] `verify` and `feedback` MCP tools; agent write-back
- [ ] Check-and-retry (CRAG-style) in `ask_context`
- [ ] Snapshot export/import with model-version check and background re-embed
- [ ] Exit test: ≥ 80% of planted stale facts found, < 10% false alarms; imported snapshot scores the same

### Phase 4 — Images, then audio and video

- [ ] Diagrams as source (draw.io, PlantUML, Mermaid) parsed exactly
- [ ] Images: OCR + vision description (fixed schema) + image embedding; diagram labels linked to code; arrows → claims
- [ ] Audio: VAD + Whisper + diarization → moments (30–90 s)
- [ ] Video: keyframes on scene/slide change, pHash de-dup, OCR on screen shares, captions only for slides/diagrams, deep links to timestamps
- [ ] Decision candidates from transcripts
- [ ] Exit test: diagram and meeting questions within 10 points of text questions **(Mac)**

### Phase 5 — Scale and team use

- [ ] Convention mining from commits (counted) and reviews (clustered, confirmed by a person)
- [ ] Business change timeline (epics and components over time, PR volume per service)
- [ ] Learning-to-rank from logged judgments
- [ ] Central server mode; per-user source permissions (ACL filtering)
- [ ] `VectorStorePort` for Qdrant/LanceDB beyond ~10M segments

### Phase 6 — User interface (waits for design references)

- [ ] Chat and microphone for the interview channel
- [ ] Source setup with the three Atlassian routes
- [ ] Ingestion status, decision ledger view, search with citations

## 6. Measurements

None yet. Phase 0 fills this in from the M4 Pro.

## 7. Needs a real-model run on the Mac

This build environment cannot reach Hugging Face or Ollama, so these are built against fakes and
must be run once on the MacBook Pro:

- Download and pin sha256 for every model in `models/registry.yaml`.
- Perception worker with real backends (EmbeddingGemma 2 in bf16/fp32, Docling, Whisper, Decision Maker).
- Phase 0 benchmark numbers (§6) and every Phase exit test marked **(Mac)**.

## 8. Open questions

- Is it fine to add a stable `symbolKey` property to code-graph nodes? We work without it by stripping job prefixes.
- Will people who receive a snapshot have the same Confluence/Jira access? If not, per-user filtering comes before sharing.
- UI design references (before Phase 6).

## 9. Change log

- 2026-12-11 · Repository created. Skeleton, core, config, inference and store packages; store contract green on memory and Neo4j 2025.10.
