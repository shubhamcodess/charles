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
| 0 | Spikes and the yardstick | Harness and synthetic golden set built; Kafka corpus and laptop measurements pending (need network and the Mac) |
| 1 | MVP, text only | Built and green with fakes; real-model checks, link audit and latency pending (Mac) |
| 2 | Decision ledger and interview channel | Built and green with fakes; real-model exit test pending (Mac) |
| 3 | Verification and agentic retrieval | Built and green with fakes; real behaviour check and the code-graph relation queries pending (Mac) |
| 4 | Images, then audio and video | Built and green with fakes; vision, Whisper with diarization, keyframes and the 10-point exit test pending (Mac) |
| 5 | Scale and team use | Built and green with fakes; real feedback for learned ranking, Qdrant at scale and central mode with real Atlassian permissions pending (Mac) |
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

### Built in Phase 1

- **D-040 · 2026-12-11 · Never tombstone on an empty listing.** A connector that lists nothing (an
  unreachable folder, an expired token that returns an empty page) would otherwise read as "everything
  was deleted". Deletions apply only to id families present in the listing, and a missing folder root
  is an error, not an empty source.
- **D-041 · 2026-12-11 · Ticket keys resolve only against known ticket entities**, never against a bare
  `ABC-123` pattern (plan §linking). A key in a commit links only once the Jira source has listed it.
- **D-042 · 2026-12-11 · Identifiers typed in a question are anchors.** The document lexicon leaves out
  short bare method names as too ambiguous, but a camelCase or snake_case word in a question is a
  deliberate reference, so the ranker matches it to method members directly.
- **D-043 · 2026-12-11 · Structural spread at query time:** a class anchor also reaches what names its
  methods (×0.7), a method anchor what names its class (×0.6), and other sections of a document that
  names the anchor get ×0.6. Nothing is copied onto children at write time.
- **D-044 · 2026-12-11 · Rerank and gate against the question plus explicit anchor names.** "Why was
  this changed?" with a node id means nothing to a reranker without the symbol's name.
- **D-045 · 2026-12-11 · `insufficient` only when nothing passes the gate.** One good hit is an answer;
  fewer than two passing triggers one widened retry first.
- **D-046 · 2026-12-11 · The MCP endpoint is stateless** (a server and transport per POST, JSON
  responses). It sits behind the same key check as REST, scales trivially and needs no session store.
- **D-047 · 2026-12-11 · Secrets never travel on a command line.** The CLI takes them from an env var
  name or stdin only, rejects secret-looking `--root` values, and git gets tokens through
  `GIT_CONFIG_*` environment variables (an `http.extraHeader`), never in a URL or argv.
- **D-048 · 2026-12-11 · The perception worker only touches files under allowed roots**
  (`KG_WORKER_ALLOWED_ROOTS`, default the data dir) and answers 403 otherwise, so a request cannot read
  arbitrary files. Folder sources outside the data dir must be added to that list.
- **D-049 · 2026-12-11 · Interim decision model.** Until a trained Decision Maker exists, the real
  worker answers yes/no and verify questions with the reranker and choices by embedding similarity.
- **D-050 · 2026-12-11 · Evaluation reports per-system scores, not one number:** `full` against
  `bm25-only`, `vector-only`, `no-graph` and `no-rerank`, plus freshness violations. On fakes the graph
  channel helps anchored questions a lot and costs a little on unanchored ones; only real models can
  say whether that trade holds.

### Built in Phase 2

- **D-051 · 2026-12-11 · `asOf` means valid time.** "As things stood on that date" is answered from
  validFrom/validTo alone, so a page edited later still shows its old text for the old date. The
  record-time axis (recordedAt/recordEnd) stays for audit and `includeHistory`. When an edit replaces
  a segment, the old one's validTo is set to the new version's date (or now if the source gives none).
- **D-052 · 2026-12-11 · A code change may replace a design decision.** For supersession only, a
  commit, or a merged pull request, counts at authority 0.8: above a page (0.75), below an ADR (0.9).
  It changed the code, and code outranks documents in the trust order. Reviews, meetings and chat
  still cannot override a page without a person confirming in the channel.
- **D-053 · 2026-12-11 · Supersession chains are linear in decision time.** Sources arrive out of
  order (an old page synced after a newer commit), so after every supersession the chain is
  re-ordered by decidedAt: each decision is superseded by the next one, its validTo is that one's
  date, and skipped links are marked `folded`. A revert then restores only the decision just before.
- **D-054 · 2026-12-11 · Revert commits are not decisions.** Their message quotes the reverted change,
  so they are applied as reverts and skipped by the candidate pass. The commits pack's
  `revertPattern` must capture the reverted title in group 1.
- **D-055 · 2026-12-11 · Ledger runs after every sync** on the segments that sync added
  (`SyncDeps.afterIngest`), with pack decision hints and the pack revert pattern. Pipeline does not
  depend on the ledger; the runtime wires them.
- **D-056 · 2026-12-11 · Channel answers are stored as notes** with externalId `answer:<questionId>`;
  a question counts as answered when that note exists. Confirmation questions take yes, no or skip;
  gap questions take the decision in a sentence or skip.
- **D-057 · 2026-12-11 · Channel uploads stay in their own folder.** Over HTTP, files are uploaded
  first and a post names them; a post can only attach files from `uploads/channel/<project>/`, so a
  key cannot make the server read other local files. The CLI, run by the owner, takes local paths.
- **D-058 · 2026-12-11 · Agent writes.** `record` needs a write key. Agent decisions are stored with
  origin `agent` and the key name as author, and the skill tells agents to record a decision only
  after the user confirmed it. Links added by hand or by agents use method `manual`; ledger links to
  evidence use method `model` (new `LinkMethod`).

### Built in Phase 3

- **D-059 · 2026-12-11 · Claims are extracted by rules, not a model.** A sentence that names known
  code (`Class`, `Class.member`, including symbols that have since disappeared) yields an `exists`
  claim per name, one relational claim per route, config key, topic or callee it ties to its first
  name, and a `behaviour` claim when it states numbers or outcomes and made no relational claim.
  Extraction runs after every sync (cheap); checking runs lazily.
- **D-060 · 2026-12-11 · What counts as drift.** `contradicted` only from evidence: a symbol marked gone,
  a `Class.member` whose class was scanned with members and has no such member, a relation the code
  graph answers with other objects, or a behaviour check the model calls contradicted at ≥ 0.7. An
  empty relation answer, an unknown name or missing source is `insufficient`, never drift. A segment is
  `drifted` if any claim is contradicted, `verified` if a relational or behaviour claim is supported (or
  every name merely exists), otherwise `unverifiable`.
- **D-061 · 2026-12-11 · Verdicts are cached per claim and commit** (`ver_` id from claim and commit)
  and re-checked only when the subject's repository commit moves. A person's or agent's verdict on a
  segment wins over the checks until the commit moves.
- **D-062 · 2026-12-11 · Lazy verification in `ask_context`.** The top six gated results (not commits
  or review threads) are checked within 1.5 s; scores are recomputed with the new state. If the top
  three have all drifted, the query is retried wider and results that still hold go first (CRAG-style).
  Drifted results stay in the pack, flagged.
- **D-063 · 2026-12-11 · Code-graph relations come from a pack.** `packs/code-graph.yaml` holds the
  Cypher for `calls`, `reads-config` and `exposes-route`, run through the code graph's read-only query
  tool. The relationship names are a guess at its schema and are **not confirmed**; a relation the
  pack does not define is reported as unverifiable. Check on the Mac (§7).
- **D-064 · 2026-12-11 · Snapshots.** A folder with `manifest.json`, gzipped JSON lines and blobs.
  Never in it: credentials, API keys, the code-graph key, query logs. Source cursors stay, so the
  importer syncs only diffs with their own credentials. Import keeps vectors only from the local
  embedding model and queues the rest for `reembed`.
- **D-065 · 2026-12-11 · Verification never crosses projects.** The verifier drops segment ids of other
  projects before reading them; REST `verify` answers 404 for them.

### Built in Phase 4

- **D-066 · 2026-12-11 · Diagram files are parsed, not looked at.** draw.io (plain and compressed
  pages), PlantUML and Mermaid become nodes and edges with no model. Each arrow becomes a sentence.
  Only an arrow whose label says how the parts talk becomes a checkable claim: an HTTP method and path
  or a call word gives "A calls B", a publish or consume word with a topic gives a topic claim.
  Any other arrow is written "A connects to B (label)", which claims nothing, because a bare arrow can
  mean data flow, dependency or ownership. Text formats keep their source as a code block; draw.io XML
  is dropped.
- **D-067 · 2026-12-11 · Media files are copied into a hash-addressed blob store**
  (`<data>/blobs/sha256/ab/<sha>.<ext>`, stored relative to the data directory) and read by a heavy
  `media` job, so a long recording never holds up a text sync. A file whose bytes match the ingested
  copy is never read again. The perception worker reads the stored copy, because it only opens files
  under the data directory. `KG_MEDIA=off` skips media; `KG_TRANSCRIBE_LANGUAGE` pins a language
  (unset by default, so English-and-Hindi meetings are detected).
- **D-068 · 2026-12-11 · Recordings become moments of 30 to 90 seconds**, cut at a change of speaker or
  a pause of 2 s once 30 s long, always by 90 s; a short tail joins the moment before. One moment is
  one segment (modality `transcript`) with its start and end, so an answer cites a point in the talk.
  The interview channel uses the same moments.
- **D-069 · 2026-12-11 · Pictures and video frames.** A picture gets the vision model's fixed-schema
  description, its labels, its arrows as sentences (D-066) and its OCR text, as one `image` segment
  linked to its blob. In a video, keyframes within 6 bits of perceptual hash of a kept frame are
  dropped; slides, diagrams and charts get a description, screenshots only their text, photos and
  unreadable frames nothing. Frames are `frame` segments at their time, in recording order with the
  transcript. With the data directory known, image and frame segments are embedded with their
  picture for embedders that take one.
- **D-070 · 2026-12-11 · Decisions said out loud.** Transcript moments go through the same decision
  pass as text; pictures and screen text do not. `packs/meetings.yaml` adds spoken cues ("let's go
  with", "so the decision is", "we're agreed", and a few Hindi-English phrasings as Whisper may write
  them; those are unconfirmed).
- **D-071 · 2026-12-11 · Citations of recordings carry the time**, and a web link gets `#t=<seconds>`
  so it opens at the moment.

### Built in Phase 5

- **D-072 · 2026-12-11 · Conventions are mined, never written by a model.** Commit rules are counted
  per repository from at least 10 commits (merges and reverts left out): conventional prefix and scope,
  ticket key, title length, imperative mood, case, no full stop, body, sign-off, tests with code.
  A rule is kept only when most commits follow it (60 %, or 80 to 90 % for the stricter ones) and is
  shown with its count and examples. Review rules come from clustering the opening comment of review
  threads (cosine 0.8 to the cluster centre, at least 3 distinct pull requests); the wording is the
  most typical comment, quoted. They stay candidates until a person confirms or rejects them with
  `kg conventions confirm|reject` or `POST /api/v1/conventions/:id/review`, never through MCP.
  Reviewed rules survive re-mining, and a new cluster close to a reviewed rule is not offered again.
  Mining runs as a `conventions` job after a git or GitHub sync that added segments, or on
  `kg conventions mine`. The MCP `conventions` tool labels rules counted, candidate or confirmed and
  hides rejected ones.

- **D-073 · 2026-12-11 · The change timeline counts, it does not summarise.** Commits (merges left
  out), pull requests opened and merged, and tickets created and resolved are counted per repository,
  epic or component, per week (Monday start, UTC) or month, over a window (26 weeks or 12 months by
  default). Commits and PRs reach an epic or component only through the tickets they reference, by
  source link or by ticket key in their text; work naming no ticket is counted as "(no ticket)", not
  guessed. "Per service" means per repository until the code graph's service map is joined in. Served
  as the MCP tool `changes`, `GET /api/v1/changes` and `kg changes`. Jira now keeps the resolution date.

- **D-074 · 2026-12-11 · Ranking weights are learned from feedback, proposed, and applied by hand.**
  Every query already logs the features of what it returned. Feedback gives preference pairs: helpful
  over unhelpful, and helpful over unjudged results shown above it at half weight. A pairwise logistic
  regression pulled toward the current weights proposes new ones, rescaled to the same total so the
  relevance gate keeps its meaning. The move per weight is capped at 0.15 and shrinks with little data
  (confidence n/(n+200)); nothing is proposed below 30 pairs from 10 queries; the penalty for
  contradicted or drifted content never weakens; one query in five is held out and the proposal is
  recommended only if it orders those pairs at least as well. `kg rank learn <project>` shows the
  proposal, `--apply` writes it to `<data>/ranking/<project>.json` (the server picks it up within
  seconds), `kg rank reset` goes back to the defaults. Weights are per project and per installation,
  not part of snapshots.

- **D-075 · 2026-12-11 · Central server mode applies source permissions per key.** `KG_MODE=local`
  (default) is one person on their own machine: no filtering, and `kg serve` refuses a non-loopback
  `KG_HTTP_HOST`. `KG_MODE=central` is a shared server: each API key carries principals
  (`kg key create --principal user:<id> --principal group:<name>`; also `security:<level>`, `role:`, or
  `*` for everything), and an artifact with an ACL from its source (Confluence page restrictions, Jira
  security level) is visible only to a key that holds one of its principals. A key with no principals
  sees only unrestricted content. The viewer always comes from the key, never from the request. It is
  applied in ranking (every recall path and retry), reading, verification, history, the change
  timeline, the overview (no total segment count), decisions (one found only in content the viewer
  cannot read is hidden; recorded ones stay visible, with unreadable evidence removed) and channel
  questions. Not readable answers exactly like not found. Known gaps, recorded: lexicon terms (ticket
  keys and names) are shared across the project, and conventions are mined from repositories, which
  carry no ACL. Principals are written by hand for now; mapping them from Atlassian or GitHub
  accounts automatically is open.

- **D-076 · 2026-12-11 · Vectors can move to Qdrant; the graph stays the source of truth.**
  `VectorStorePort` (upsert, search, existing, delete) is wrapped around the graph store by
  `withVectorStore`, so nothing above the store changes. `KG_VECTOR_BACKEND=qdrant` writes embeddings to
  Qdrant over REST (one collection per model and dimension, cosine, keyword indexes on project, source,
  artifact, kind, modality and repo; `docker compose --profile qdrant up -d`, loopback only, key from
  `KG_QDRANT_API_KEY`). Search over-fetches three times and the graph then applies current, as-of,
  history and every other filter, so validity and permissions are never decided in Qdrant. Purging a
  source or deleting a project deletes its points. Known limits: embeddings written before the switch
  are not in Qdrant until re-embedded (the next `kg sync` embeds the missing ones), snapshots carry no
  vectors from Qdrant so an import re-embeds, and LanceDB is not done because it needs a native
  dependency; the port makes it a single adapter later.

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
| `@kg/admin` | Organizations, projects, sources and credentials, API keys with scopes, code-graph pairing |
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

- [x] Evaluation harness: corpus loader, golden-question format, metrics (recall@k, nDCG@10, MRR, freshness violations, tokens, latency), ablations
- [x] Seed golden set on a synthetic estate (checked into `eval/`), runnable in CI with fakes
- [ ] Public corpus importer for Apache Kafka (code, KIPs, Jira, PRs) **(network to those sites)**
- [ ] 50–100 hand-written Kafka questions with labelled answers **(human)**
- [x] Benchmark script (`pnpm bench`): embed speed (run once with `KG_EMBED_DIMENSIONS=768` and once with `256`), reranker latency on 50 pairs, decision latency, Docling pages/min (`--pdf`), Whisper speed (`--audio`), ingest and vector query time for N segments (`--store neo4j --segments 100000`)
- [ ] Run the benchmark on the M4 Pro and record numbers in §6 **(Mac)**
- [ ] Confirm rescored binary vector index on a newer Neo4j image **(Mac)**
- [ ] Sign in to an Atlassian MCP server and list its real tools **(Mac, needs an Atlassian account)**

### Phase 1 — MVP, text only

- [x] Repository skeleton, CLAUDE.md, NORTHSTAR.md, licence, compose, env example
- [x] Domain model with bitemporal fields and symbol keys (`@kg/core`)
- [x] Settings, data-dir layout, encrypted credentials, hashed API keys (`@kg/config`)
- [x] Model ports, HTTP clients, native converters, fakes, model registry (`@kg/inference`)
- [x] `KnowledgeStore` port; memory and Neo4j adapters; contract suite green on both (`@kg/store`)
- [x] Organizations, projects, API keys with scopes; optional code-graph pairing
- [x] Segmenter (structure-first, 200–500 tokens, title + heading prefix) and secret redaction
- [x] Pipeline: normalize → segment → enrich → embed → link → write, idempotent by content hash
- [x] Incremental sync: cursors per source, segment diff, tombstones, `PREVIOUS_VERSION`
- [x] Job queue with resource governor (one heavy job at a time, interactive first, backfill newest first)
- [x] Connector: git (own bare mirror, commits as segments, Markdown/ADRs in the tree)
- [x] Connector: GitHub PRs and review threads via REST with a PAT
- [x] Connector: local folder (Markdown/HTML/text natively; PDF/Word/PowerPoint/Excel via Docling worker)
- [x] Connector: Confluence via REST token (Cloud and Data Center)
- [x] Connector: Jira via REST token (JQL with `updated >=` cursor, comments, changelog → timeline)
- [x] Connector: Confluence/Jira via MCP with SSO sign-in (OAuth flow, encrypted refresh token, partial-field marking)
- [x] Connector: Confluence/Jira export upload (HTML/Word zip, CSV/XML), versions by page id
- [x] Source packs in `packs/` (Jira fields, Confluence templates, commit conventions, ticket keys)
- [x] Linking: lexicon from the code-graph MCP server or from git trees; Aho-Corasick across case styles
- [x] Linking: git chain (ticket keys in commits/branches/PRs, diff hunks → methods, review comments → code)
- [x] Ranking: hybrid recall + RRF, rerank, freshness and authority priors, packing with citations
- [x] MCP server: `ask_context`, `search_knowledge`, `context_for_code`, `read_artifact`, `ingest_status`, `knowledge_overview`; key auth; content wrapping
- [x] HTTP API for sources, sync, keys and admin
- [x] CLI `kg`: init, org/project/key admin, add-source, sync, ask, serve
- [x] Combined skill v1 (`skills/code-and-knowledge/SKILL.md`)
- [x] Perception worker v1: `/embed`, `/rerank`, `/convert`, `/decide/*`, `/health` with fake backends in tests
- [x] Exit test on the harness: beats BM25-only and vector-only on nDCG@10 and recall@20 with fakes (`eval/test/harness.test.ts`)
- [ ] Same exit test with real models **(Mac)**
- [ ] Exit test: 200-link audit ≥ 0.9 precision for lexicon and git chain **(human + real data)**
- [ ] Exit test: p95 `ask_context` < 3 s **(Mac)**
- [x] Exit test: second sync after a few edits touches only changed segments

### Phase 2 — Decision ledger and interview channel

- [x] Decision candidate detection (Decision Maker yes/no + pack hints)
- [x] Targeted extraction with a fixed schema (Ollama); scope resolved against the lexicon
- [x] Supersession: overlapping scope + similarity → three-way check → auto-apply or ask
- [x] Bitemporal decision history, reverts
- [x] Interview channel API + CLI: text, attachments, links, exports, recorded audio (transcribed locally)
- [x] Gap questions generated from the ledger, answered in the channel, confirmed answers become decisions
- [x] MCP tools: `record`, `decisions`, `history`, `conventions` (`conventions` lists what exists; mining is Phase 5)
- [x] Exit test (fakes): on 30 seeded decision chains the current decision ranks first ≥ 90%; no superseded decision returned as current
- [ ] Same exit test with real models (extraction and verify by the real Decision Maker) **(Mac)**

### Phase 3 — Verification and agentic retrieval

- [x] Claim extraction from relational statements about code entities (rule-based, D-059)
- [x] Structural checks against the paired code graph (exists, calls, publishes, config, routes)
- [ ] Relation queries confirmed against the real code-graph schema (`packs/code-graph.yaml`) **(Mac)**
- [x] Behavioural pre-check (three-way) with code read from the code graph
- [x] Verification cache per claim and commit; feeds priors; staleness signals
- [x] `verify` and `feedback` MCP tools; agent write-back
- [x] Check-and-retry (CRAG-style) in `ask_context`
- [x] Snapshot export/import with model-version check and background re-embed
- [x] Exit test (fakes): ≥ 80% of planted stale facts found, < 10% false alarms; imported snapshot scores the same
- [ ] Same exit test with the real Decision Maker, including behaviour changes stated as numbers **(Mac)**

### Phase 4 — Images, then audio and video

- [x] Diagrams as source (draw.io, PlantUML, Mermaid) parsed exactly (D-066)
- [x] Images: OCR + vision description (fixed schema) + image embedding; diagram labels linked to code; arrows → claims (D-069; labels link through the lexicon like any text)
- [x] Audio: VAD + Whisper + diarization → moments (30–90 s) (D-068; VAD and diarization run in the worker, checked on the Mac)
- [x] Video: keyframes on scene/slide change, pHash de-dup, OCR on screen shares, captions only for slides/diagrams, deep links to timestamps (D-069, D-071)
- [x] Decision candidates from transcripts (D-070)
- [x] Exit check with fake models: every medium read, meeting answers cited at the right moment (§6)
- [ ] Exit test: diagram and meeting questions within 10 points of text questions **(Mac)**
- [ ] Whisper diarization on an English-plus-Hindi meeting, and the Hindi decision cues **(Mac)**

### Phase 5 — Scale and team use

- [x] Convention mining from commits (counted) and reviews (clustered, confirmed by a person) (D-072)
- [x] Business change timeline (epics and components over time, PR volume per service) (D-073)
- [x] Learning-to-rank from logged judgments (D-074)
- [x] Central server mode; per-user source permissions (ACL filtering) (D-075)
- [x] `VectorStorePort` for Qdrant beyond ~10M segments (D-076); LanceDB adapter left for later

### Phase 6 — User interface (waits for design references)

- [ ] Chat and microphone for the interview channel
- [ ] Source setup with the three Atlassian routes
- [ ] Ingestion status, decision ledger view, search with citations

## 6. Measurements

Laptop numbers: none yet. Phase 0 fills this in from the M4 Pro.

Plumbing check with fake models (cloud build machine, in-memory store, synthetic estate, 24 questions,
2026-12-11). These numbers say only that the parts work together, not how good retrieval is:

| system | nDCG@10 | R@20 | MRR | stale wins |
|---|---|---|---|---|
| full | 0.860 | 1.000 | 0.796 | 1 |
| bm25-only | 0.688 | 0.764 | 0.639 | 4 |
| vector-only | 0.740 | 0.955 | 0.666 | 3 |
| no-graph | 0.867 | 0.979 | 0.821 | 1 |
| no-rerank | 0.819 | 0.976 | 0.725 | 1 |

Phase 2 exit test with fake models (30 template-generated chains of two to four versions; four end in
a revert; ten arrive out of order; same machine and date). The first run found real defects (commits
could not replace pages, revert messages were read as decisions, out-of-order chains, a too-narrow
"switch X from" cue); after fixing those (D-052 to D-054) every check passes. The fakes share the
templates' cue words, so this checks the mechanics, not extraction quality:

| check | result |
|---|---|
| current decision first (`decisions`) | 100% |
| current evidence first (`ask_context`) | 100% |
| decision that held then first (`asOf`) | 100% |
| superseded decisions shown as current | 0 |
| versions with no decision extracted | 0 |

Phase 3 exit test with fake models (40 services, one current and one stale page each, the stale page
newer; 20 pages that name code without a checkable claim; same machine and date). The pages are
written in the shapes the claim rules know, so this checks the mechanics of the checks:

| check | result |
|---|---|
| stale facts found | 35/40 (88%) |
| false alarms | 0/60 |
| renamed method, removed class, topic, config key, route, callee, behaviour negated | 5/5 each |
| behaviour with a changed number ("3 times" vs "5") | 0/5: the fake verify matches words, not numbers |
| stale page above the current one in `ask_context` | 30/40 without the code check, 5/40 with it |
| retrieval scores after a snapshot round trip | identical (nDCG@10 0.860 → 0.860) |

Phase 4 exit check with fake models (a generated folder of 12 services, each with a design page, a
diagram file in Mermaid, PlantUML or draw.io, an architecture picture and a three-minute meeting, each
holding one fact the others do not; read through the real folder sync and media step; same machine and
date). The stand-ins read pictures from sidecar files and recordings from subtitles, so this checks
parsing, moments, citations and ranking of media segments, not the vision or speech models:

| group | nDCG@10 | recall@5 | gap to text |
|---|---|---|---|
| text | 1.000 | 1.000 | |
| diagram | 1.000 | 1.000 | 0.000 |
| picture | 1.000 | 1.000 | 0.000 |
| meeting | 0.631 | 1.000 | 0.369 |

Every meeting answer was found in the right moment and cited with its time (12/12). Meetings land
second or third: the stand-in reranker scores the moment only a little above the design page, and the
recording's authority (0.35 against 0.7) tips it. Not tuned against fakes; the Mac run with the real
reranker decides whether recording authority needs to change for questions about what was agreed.

## 7. Needs a real-model run on the Mac

This build environment cannot reach Hugging Face or Ollama, so these are built against fakes and
must be run once on the MacBook Pro:

- Download and pin sha256 for every model in `models/registry.yaml`.
- Perception worker with real backends (EmbeddingGemma 2 in bf16/fp32, Docling, Whisper, Decision Maker).
- Phase 0 benchmark numbers (§6) and every Phase exit test marked **(Mac)**.
- `pnpm eval` with `KG_INFERENCE_MODE=real` against the worker; record the table in §6 and compare
  with the fake run below.
- Qwen3-Reranker prompt format and yes/no token ids in `workers/perception/kg_worker/backends/real.py`.
- EmbeddingGemma query and document prompts, and quality at 768 vs 256 dimensions.
- Whisper on an English-plus-Hindi meeting (mlx-whisper on Apple silicon, faster-whisper otherwise).
- Docling on a real Confluence Word export and a PDF with diagrams.
- Atlassian MCP: real tool names and fields for Rovo and the community server (`packs/atlassian-mcp-*.yaml`).
- p95 `ask_context` latency with Neo4j and real models (target < 3 s).
- Phase 2 decision chains with the real extractor (Qwen3 via Ollama, fixed schema) and the real verify
  model; also write ten chains in free prose, not templates, and check them the same way.
- Supersession thresholds (similarity 0.55, auto-apply 0.75, ask below 0.7) against real embeddings.
- Code-graph relation queries in `packs/code-graph.yaml`: read the real schema with the code graph's
  schema tool, fix the relationship and property names, add `publishes-to` and `consumes-from`, then
  run `kg verify <project> --all` on a paired project and spot-check twenty drifted segments.
- Phase 3 behaviour check with the real Decision Maker, including changed numbers, and its
  contradiction threshold (0.7).
- Phase 4 with real models: Gemma vision on real architecture pictures and slides (fixed schema),
  OCR, PySceneDetect keyframes and the 6-bit hash threshold on a screen recording, Whisper with
  diarization on an English-plus-Hindi meeting (and whether the Hindi cues in `packs/meetings.yaml`
  match what it writes), then `pnpm eval` for the 10-point media check. If meetings still trail, look
  at recording authority (0.35) for questions about what was agreed.
- Phase 5: `kg conventions mine` on a real repository with review history, and confirm or reject the
  candidates by hand; `kg rank learn` once real `feedback` has built up (at least 30 pairs over 10
  queries) and compare the eval before and after `--apply`; Qdrant with real embeddings on a large
  project (`KG_VECTOR_BACKEND=qdrant`) for latency and recall against the graph store; central mode
  with keys whose principals match real Confluence restrictions and Jira security levels.

## 8. Open questions

- Is it fine to add a stable `symbolKey` property to code-graph nodes? We work without it by stripping job prefixes.
- Will people who receive a snapshot have the same Confluence/Jira access? If not, per-user filtering comes before sharing.
- UI design references (before Phase 6).

## 9. Change log

- 2026-12-11 · Repository created. Skeleton, core, config, inference and store packages; store contract green on memory and Neo4j 2025.10.
- 2026-12-11 · Admin (orgs, projects, keys, credentials, pairing), linking (lexicon, git chain), connectors (git, GitHub, folder, Confluence and Jira by REST, MCP sign-in and export), source packs.
- 2026-12-11 · Pipeline: segmenter, redaction, idempotent ingest, incremental sync with tombstones, embedding, job runner with a resource governor and schedules.
- 2026-12-11 · Ranking: query understanding, hybrid recall with RRF, graph expansion, rerank, priors, gate and retry, packing with citations.
- 2026-12-11 · MCP server (six read-only tools), REST API, `kg` CLI, Python perception worker.
- 2026-12-11 · Combined skill v1, evaluation harness with a synthetic golden set; structural spread and anchor-aware reranking (D-043, D-044). Phase 1 built and green with fakes.
- 2026-12-11 · `pnpm bench` laptop benchmark script.
- 2026-12-11 · Phase 2: decision ledger, interview channel, history timeline; `decisions`, `history`, `conventions`, `record` MCP tools; REST and CLI for decisions and the channel; ledger runs after sync; valid-time `asOf` (D-051 to D-058); decision-chain exit test green with fakes.
- 2026-12-11 · Phase 3: rule-based claims, verifier with per-commit cache, lazy check and retry in `ask_context`, `verify` and `feedback` MCP tools, REST and CLI verification, `@kg/snapshot` export/import with `kg snapshot` (D-059 to D-065); planted-stale-fact and snapshot exit tests green with fakes.
- 2026-12-11 · Phase 4: diagram parsing (draw.io, PlantUML, Mermaid), blob store, `media` job with moments, keyframe de-dup and picture descriptions, spoken decision cues, timed citations with `#t=` (D-066 to D-071); media exit check green with fakes.
- 2026-12-11 · Phase 5: convention mining with review by a person, business change timeline, learned ranking weights per project, central server mode with per-key source permissions, vector store port with a Qdrant adapter (D-072 to D-076); built and green with fakes. Stopped before Phase 6.
