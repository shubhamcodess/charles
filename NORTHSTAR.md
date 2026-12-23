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
| 0 | Spikes and the yardstick | Harness, synthetic golden set and M4 Pro benchmark done; Kafka importer built (D-085), full import, hand-written questions and the newer Neo4j vector index pending |
| 1 | MVP, text only | Real-model exit tests pass on the Mac (retrieval, p95 `ask_context` 1.7 s); link audit pending |
| 2 | Decision ledger and interview channel | Redefined by D-081 (timeline for agents, no model decides); real exit test passes |
| 3 | Verification and agentic retrieval | Real-model exit test passes (40/40 stale facts, no false alarms); relation queries checked against the code graph's source (D-084), live run pending |
| 4 | Images, then audio and video | Real pictures, speech and slide videos read end to end; diagrams and pictures match text, meetings rank second (0.37 gap, recording authority); diarization pending |
| 5 | Scale and team use | Built and green with fakes; real feedback for learned ranking, Qdrant at scale and central mode with real Atlassian permissions pending (Mac) |
| 6 | User interface | Planned as parts 6a to 6l (D-087); 6a and 6b (admin, media, jobs and sign-in API, D-088 to D-091) and 6c (app shell, D-092) and 6d (admin pages, D-093) and 6e (sources, D-094) and 6f (status and jobs, D-095) and 6g (ask, search and the reader, D-096) built and green, with review feedback applied across them (D-097), and 6h (decisions and history, D-098) and 6i (interview channel, D-099) and 6j (verification and ranking, D-100) and 6k (code view, D-101) and 6l (conventions, D-102): all of Phase 6 built, with no links into the code graph's UI (D-103) and the code graph's review fixes applied (D-105); checking it on the Mac next |

## 3. Decision ledger

Format: **ID · date · decision** — reason. Superseded entries stay, marked ~~struck~~ with a pointer.

### Product

- **D-001 · 2026-12-11 · Separate product, repository and Neo4j from the code-graph engine.** Each
  product scales, upgrades and backs up on its own, and this one can be open-sourced alone. No shared
  database. (Shubham)
- **D-002 · 2026-12-11 · No bulk LLM summarization.** Index raw segments with provenance and rank
  them with embeddings, a cross-encoder reranker and small decision models. A local LLM runs only on
  small, high-signal inputs (image and diagram descriptions; decision candidates no longer, D-081). Lesson from the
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
- ~~**D-049 · 2026-12-11 · Interim decision model.**~~ Superseded by D-077 (verify) and D-081 (decisions). Until a trained Decision Maker exists, the real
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
- ~~**D-052 · 2026-12-11 · A code change may replace a design decision.**~~ Superseded by D-081: no automatic supersession. For supersession only, a
  commit, or a merged pull request, counts at authority 0.8: above a page (0.75), below an ADR (0.9).
  It changed the code, and code outranks documents in the trust order. Reviews, meetings and chat
  still cannot override a page without a person confirming in the channel.
- **D-053 · 2026-12-11 · Supersession chains are linear in decision time.** Still applies to recorded
  decisions (D-081). Sources arrive out of
  order (an old page synced after a newer commit), so after every supersession the chain is
  re-ordered by decidedAt: each decision is superseded by the next one, its validTo is that one's
  date, and skipped links are marked `folded`. A revert then restores only the decision just before.
- ~~**D-054 · 2026-12-11 · Revert commits are not decisions.**~~ Superseded by D-081: reverts appear in the timeline and the agent reads them; `revertPattern` is gone. Their message quotes the reverted change,
  so they are applied as reverts and skipped by the candidate pass. The commits pack's
  `revertPattern` must capture the reverted title in group 1.
- ~~**D-055 · 2026-12-11 · Ledger runs after every sync**~~ Superseded by D-081: `afterIngest` only extracts claims. on the segments that sync added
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
  tool. A relation the pack does not define is reported as unverifiable. The queries were a guess
  until D-084 checked them against the code graph's source.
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
- **D-070 · 2026-12-11 · Decisions said out loud.** Since D-081 the cues only flag decision wording in the
  timeline. Transcript moments go through the same decision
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
  `kg conventions confirm|reject|reopen` or `POST /api/v1/conventions/:id/review`, never through MCP.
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

### From the first real-model runs on the Mac

- **D-077 · 2026-12-11 · Truth and decision questions go to an NLI model, not the reranker.** The
  decision-question part is superseded by D-081; the NLI verifier stays.
  Supersedes the yes/no and verify parts of D-049. The Qwen3 reranker measures topical relevance: it
  gave "tries 4 times" and "tries 2 times" the same score against code that says 4, and scored "We
  decided to switch … to Kafka" at 0.07 on "does this state a decision". The worker now answers
  `verify` with an NLI cross-encoder (`MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli`, MIT):
  entailment → supported, contradiction → contradicted, neutral → insufficient. The decision-candidate
  question is answered by the higher entailment of "The team decided something." and "This text sets a
  rule or policy that people must follow.", threshold unchanged at 0.5. The worker keys this on the
  question text (`_YES_NO_HYPOTHESES`, guarded by a test against `DECISION_QUESTION`); other yes/no
  questions, such as the relevance gate, stay on the reranker. Calibrated on a hand-written probe set,
  not on the eval templates: 10/10 decisions and 1/16 non-decisions pass, 9/9 verify probes right.
- **D-078 · 2026-12-11 · Rerank with MLX and a shared prefix; skip the gate when the reranker already
  passed.** On Apple silicon the worker reranks through `mlx-lm` (same checkpoint): the instruction
  and query are run once per question and their attention cache is reused for every document, the
  cut sitting before the space that starts the document so the tokens equal the whole prompt (tested).
  Only the "no" and "yes" rows of the output head are computed. 2.4× faster than PyTorch on MPS for
  short passages, scores within precision noise. `KG_RERANK_BACKEND=torch` keeps the old path. The
  relevance gate no longer asks the yes/no model about results the reranker scored ≥ 0.7, which pass
  anyway. p95 `ask_context` 5.5 s → 1.7 s with identical retrieval scores.
- **D-079 · 2026-12-11 · Real media is tested with real files and survives a bad model answer.**
  With real models the media eval renders its pictures (SVG through Quick Look) and speaks its
  meetings (system voices, joined by ffmpeg) instead of writing placeholder bytes and sidecars, and
  reads the blob copy as the runtime does; this part of the eval needs macOS. Pictures with text are
  embedded by that text when the embedder is text-only, as `embedPending` documents. Videos are also
  sampled every `KG_KEYFRAME_INTERVAL` seconds (default 10): slides on one background produced no
  scene cut, so a slide talk lost everything shown on screen; the hash de-dup drops repeats. Ollama
  calls are capped (`num_predict` 512 for extraction, 1024 for pictures) and picture lists bounded,
  because gemma4:e4b under constrained decoding can loop on whitespace until the 2-minute timeout; a
  cut-off picture description falls back to OCR text, and a failed decision extraction skips that
  candidate (`ScanResult.failed`) instead of stopping the scan. The decision eval loads the
  repository's pack hints like the runtime does.
- ~~**D-080 · 2026-12-11 · Decisions are extracted by qwen3.5:9b with thinking off.**~~ Superseded by D-081: no model extracts decisions. Through Ollama
  0.40.21, gemma4:e4b wrote the first field of the decision form and then only whitespace (8/8
  sentences). qwen3.5:9b fills the form (about 3.7 s per candidate) and is the default
  `KG_EXTRACT_MODEL`; the extractor sends `think: false` so a thinking model spends no budget on a
  trace. The schema and instruction now say what each status means: settled wording ("decided",
  "agreed", "from now on", "let's go with", "Decision:") is accepted even when it names what it
  replaces; proposed only when the passage says it is a suggestion or not yet agreed; rejected only
  when that decision itself was turned down. gemma4:e4b stays the picture model. (Shubham)
- **D-081 · 2026-12-11 · The agent decides what was decided; the ledger serves a timeline.** No model
  reads documents to find decisions or decides which one replaced which: no candidate model, no LLM
  extraction, no automatic supersession, no automatic reverts. The `decisions` tool (and
  `GET /api/v1/decisions`, `kg decisions`) takes a query or scope and returns a dated timeline, oldest
  first: the passages search finds across every version of every source (`history: true`, so an
  edited page's older text comes back with the date it was replaced), and the decisions people or
  agents recorded on the subject, each with date, kind, authority, authors, citation and, for
  passages, a `decision wording` flag from the packs' regexes (or an ADR / decision-record kind; never
  on picture or screen text). `asOf` leaves out what was written later. The calling agent judges
  what holds, following the skill's "Reading a decisions timeline". Decisions enter the ledger only
  through `record`, `kg decide`, `POST /api/v1/decisions` and confirmed channel answers, and one
  replaces another only when the recorder names it in `supersedes`; chains stay linear (D-053) and
  `revert` restores the step before. Removed with it: the `Extractor` port and its Ollama and rule
  implementations, `KG_EXTRACT_MODEL`, the worker's entailment route for the decision question,
  channel supersession questions, `pendingSupersessions`, the `extract-decisions` job kind and the
  commits pack's `revertPattern`. Model yes/no checks that are not about decisions stay: the relevance
  gate in `ask_context`, the NLI verifier for stale facts and query intent by embedding similarity.
  Cost: `ask_context` no longer has supersession demoting older evidence unless someone recorded the
  replacement, so on the 30 chains the current version's evidence is first 73 % of the time (100 %
  before); the timeline is the tool for "what was decided". (Shubham)

### Cloud follow-ups to the real-model runs

- **D-082 · 2026-12-11 · A normal sync queues failed media jobs again.** A connector's cursor moves
  past a file whose media job then fails, so before this only `kg sync --full` read it again. After
  the connector events, a normal sync looks at the source's media jobs and puts the newest one per
  file back in the queue when it failed or was cut off by a shutdown, keeping its id and attempt
  count and moving the error to `payload.lastError`. Limits (`MEDIA_RETRY`, overridable per
  `SyncService`): 3 claims per job, and a failed job waits 5 minutes, doubled per attempt after the
  first; a job cancelled by a shutdown is retried at once and costs no attempt. Skipped: a file this
  sync already sent, a file that is gone, a file whose bytes are already ingested, and any file whose
  newest job is queued or running. Past the limit the job stays failed (visible with its attempts in
  `ingest_status`) until a full sync sends the file again as a new job. A job left `running` by a
  killed process was not covered here; D-086 reclaims it by lease.
- **D-083 · 2026-12-11 · The decisions exit test also reads ten histories written as free prose.**
  `eval/src/decisions-prose.ts` holds ten hand-written histories next to the 30 template chains:
  design pages with context and alternatives, meeting notes, pull requests, ticket comments, commit
  bodies, two ADRs, a post-incident review, a page edited in place twice, a revert, and one history
  ingested newest first; each has a page that names the same values without deciding anything. The
  questions are worded apart from the text. They are scored with the same checks and reported on
  their own, and the exit test holds both parts to the same bar. Passages are matched to versions by
  segment, because revisions of one page share an artifact (`buildEstate` fills the map and takes
  `editOf`). With fakes the timeline holds every prose version in order and as of a past date
  (100 %), no plain page is flagged, but only 11 % of prose version passages carry decision wording
  (templates 100 %). The flag stays a plain pattern match and was not widened to fit these texts;
  the skill and the tool description now say that most decisions carry no such wording and every
  entry must be read. "going forward" joins the hints because the first real-model run left those
  template pages unflagged.
- **D-084 · 2026-12-11 · Code-graph relation queries checked against the code graph's source.**
  Read from its writer and its `query_graph` service at 22d7d79: every node is `:CodeNode` plus a kind
  label, unique on `nodeId`; classes reach methods by `HAS_METHOD` (there is no `DECLARES`); `CALLS`
  joins methods; config reads are `READS_CONFIG` from a class or method and, for `@Value` fields,
  `HAS_FIELD` → `HAS_ANNOTATION` → `REFERENCES_CONFIG`, all ending at `ConfigPropertyNode.propertyKey`
  (there is no `USES_PROPERTY`); topics are `PUBLISHES_TO` / `CONSUMES_FROM` → `TopicNode.name`; routes
  are `EntryPointNode {kind: 'HTTP', name: 'VERB /path'}` with `ENTRY_POINT` to the handler and
  `HAS_ENTRY_POINT` from the class (there is no `EndpointNode`, `EXPOSES` or `HANDLES`). The old
  `reads-config` and `exposes-route` queries also lacked `$jobIds`, which `query_graph` refuses, so
  they could never have run. The pack now has all five relations, written without `CALL` (refused
  too), and a test runs them through `McpCodeGraph` on a Neo4j graph written the way the code graph
  writes one, with `query_graph`'s own rules and a second project's scan that must not leak in. A
  route mapped without a verb is stored as `ANY /path`; the verifier counts it as serving every verb.
  Still open: running against a live code-graph server with `query_graph` enabled (it is off by
  default), and whether its topic and route names keep unresolved placeholders.
- **D-085 · 2026-12-11 · The Kafka corpus is read through the product's own connectors.**
  `pnpm import:kafka` builds `eval/corpora/kafka/estate.json` with the git, Confluence, Jira and
  GitHub connectors, read anonymously, so the corpus is ingested the way a customer's would be and
  the harness scores it unchanged. Sources: commits since `--since` and documentation files from the
  repository, classes (and with `--methods`, methods) from its Java and Scala source by the source
  scanner; every page in the KAFKA space whose title starts with a KIP number (a new `root.cql`
  narrows a Confluence scope, ANDed, never widening it); KAFKA issues updated since the cut-off;
  pull requests and their review threads updated since the cut-off. Ids are readable for the
  golden set: `KIP-500`, `KAFKA-12345`, `PR-12345`, `commit:<sha12>`, `file:<path>`. Each document
  keeps its absolute time (`at`, which `buildEstate` now prefers over `daysAgo`), URL and authors.
  Limits per source, 250 ms between calls to one host, a source that fails is reported in
  `import.json` and the others still land; diffs over 200 KB are dropped. Pull requests need
  `KG_GITHUB_TOKEN` (anonymous GitHub allows 60 calls an hour) and are skipped without it. The
  estate and report stay out of git; only the hand-written `golden.json` is kept, and a new import
  never overwrites it. The cloud build cannot reach cwiki.apache.org, issues.apache.org or GitHub's
  API, so those connectors were tested on hand-made responses in each API's shape; the code part
  ran on a 400-commit clone of apache/kafka: 534 documents and 8,693 classes in under a minute,
  ingested by the harness with fakes without errors.

- **D-086 · 2026-12-14 · Running jobs hold a lease; a dead process's jobs are reclaimed.** Before
  this a job left `running` by a killed process (crash, `kill -9`, laptop shut mid-job) stayed
  running for ever: D-082 skipped its file, and a `sync-source` job blocked every later sync of its
  source because `enqueueSync` sees one open. Now every claim gets a `claimId` and a `heartbeatAt`;
  the `JobRunner` renews the jobs it holds every 30 s (`JOB_LEASE.heartbeatMs`), and when it starts
  and then at most once per heartbeat interval it calls `reclaimStaleJobs` for running jobs not
  renewed for 3 minutes (`leaseMs`). A reclaimed job keeps its id and attempt count and moves its
  reason to `payload.lastError`; the dead claim counts as an attempt, since the job itself may have
  killed the process (a file that runs the worker out of memory), so it is queued again only under
  D-082's limits (3 attempts; `notBefore` 5 minutes, doubled per attempt after the first), and past
  the limit it is failed with the reason. Claims skip a job whose `notBefore` has not come.
  A job another live process holds is never taken: that process keeps renewing it, and in Neo4j
  every claim, finish, heartbeat and reclaim takes the node's write lock before reading state and
  claim token, so two processes can no longer both claim one queued job either. A finish or heartbeat
  with an old `claimId` changes nothing; a runner whose heartbeat finds its claim gone aborts the
  handler. Jobs written before this carry no `heartbeatAt` and are judged by `startedAt`. Limits are
  per `JobRunner` (`lease` option). Not covered: a process whose event loop is blocked for longer
  than the lease looks dead, and its job may run twice (its own finish is then ignored).

### UI plan

- **D-087 · 2026-12-14 · The UI is planned as parts 6a to 6l, as a sibling of the code graph's UI.**
  Shubham wants the two products close and relatable and will share one style guide for both, so the
  plan mirrors Cerebro's step 9 (its NORTHSTAR §17k): backend API parts first (6a admin API and operator
  sign-in, 6b media, jobs and sign-in), then the same shell, switcher, sign-in pattern and agent setup
  panel, then the knowledge views. The UI is served by `kg serve` on the API port, in a frontend package
  with no product name. Code references link to the node's page in Cerebro's UI when the project is
  paired, by symbol key on the origin of the pairing's MCP URL; the products stay separate apps (D-001).
  No model answers in the UI (D-003). The stack is chosen once for both products, with the style guide.
  (Shubham asked for the plan; status: proposed until he agrees.) Refines D-008.

- **D-088 · 2026-12-14 · One operator token for the admin API; open only to this machine on a local server.**
  `KG_ADMIN_TOKEN` (at least 24 characters) is the operator's: it alone reaches `/api/v1/admin/...` and it
  can call any project route by naming the project (`x-kg-project` header or `?project=`); a project key never
  becomes the operator. Unset, a local server on a loopback address treats a request with no key as the
  operator only when its `Host` is a loopback name and its `Origin`, when sent, is loopback too, so a web page
  cannot reach it through DNS rebinding or a cross-site post. A central server without the token has no
  operator. In central mode the operator manages but reads content as a viewer with no principals, so the
  token is not a way around source permissions (rule 6). Token compared in constant time over sha256. Secrets
  stay out of every response: API keys only at creation, the pairing as `{url, hasKey}`, credentials as kind,
  label and use. Same model as Cerebro's admin token (D-087).
- **D-089 · 2026-12-14 · Media is served by id with ranges; a browser gets a signed link.** `GET
  /api/v1/blobs/:id` takes a segment id (its own blob or its artifact's) or an artifact id, checks project
  and `canSee` (hidden looks like missing), confines the path to the data folder and answers single ranges
  (206, 416) with a sandbox CSP. A `<video>` cannot send a key header, so `POST /api/v1/blobs/:id/link`
  returns a link signed with an HMAC secret held only in the process, valid one hour, that opens at the
  moment's second (`#t=`). The viewer is checked when the link is made; a restart voids every link. Media
  pipeline code is unchanged.
- **D-090 · 2026-12-14 · MCP sign-in over HTTP comes back to the API port with a one-time state.** `POST
  /api/v1/sources/:id/signin` (admin) returns the provider's address; the provider sends the browser to
  `/api/v1/signin/callback`, a public route that accepts only a random state it issued in the last ten
  minutes, once. The redirect address is `KG_PUBLIC_URL` or the loopback address the request came in on,
  never another `Host`. The tokens are stored in the source's encrypted credential exactly as the CLI flow
  stores them; when the registered redirect differs from the CLI's, the client registration is redone.
- **D-091 · 2026-12-14 · Ranking, the query log and snapshots over REST; jobs paged.** `GET /api/v1/rank`,
  `rank/learn` (dry run), `rank/apply` (409 unless recommended), `rank/reset` mirror `kg rank`. `GET
  /api/v1/queries` (admin) pages the log, drops feature vectors and keeps only result ids the caller may read.
  Snapshot download and upload are operator-only because a snapshot holds the whole project; a tar of the
  snapshot folder (plain files only, paths confined, size bounded); not offered on a central server, where
  the CLI on the server does it. `GET /api/v1/jobs` now returns `{items, total, limit, offset}` newest first
  with state, kind and source filters; cancel works on queued jobs, retry on failed or cancelled ones
  (attempts reset, the last error kept in the payload). Every route is described in `GET
  /api/v1/openapi.json`, and `/api/v1/docs` is a plain page that lists and calls them until 6c.
- **D-092 · 2026-12-15 · The UI uses the code graph's design system and stack unchanged, served by `kg serve`.**
  `design/` (DESIGN.md, tokens) is a copy of Cerebro's, kept identical so the two products look alike; the app
  is `packages/web` with Cerebro's stack (React 19, Vite, React Router, TanStack Query, Radix menus and
  tooltips, lucide icons, self-hosted Inter and JetBrains Mono) and its shell (header, collapsible rail, `[`
  toggles the panel, a drawer on phones). The API client's types are generated from the OpenAPI document
  (`pnpm --filter @kg/web gen:api`); a test fails when the committed copy is out of date. `kg serve` serves the
  built app on the API port for every path outside `/api`, `/mcp` and `/healthz`, under a policy that allows
  only the app's own scripts (no inline scripts; the theme is set by a small file before paint); a missing
  file is a 404, never the app; `/` still goes to the API docs when the app is not built. Sign-in takes the
  operator token or a project key, kept for the browser tab only; an open local server needs neither.
  `whoami` now also returns the caller's scopes, the project with its organization's name, and the pairing's
  URL (never its key), so the header can show the project and link the paired code graph. ~~That link opens the
  code graph's UI at the origin of the pairing's MCP URL; opening the paired project directly needs Cerebro to
  open a project by id from an address (asked of Cerebro, like the node address for 6k).~~ (D-103: the header
  shows the pairing as a status and never opens the code graph's UI.) No plain text links:
  links to other pages are buttons with an arrow. The sign-in screen has a quiet animated graph behind it.
- **D-093 · 2026-12-15 · Admin pages: native dialogs, a server-info route, and agent setup that proves the connection.**
  Dialogs are the browser's own `<dialog>` (focus trap, Escape, backdrop for free) styled to DESIGN.md; a
  delete names what goes (a project's counts come from `GET /api/v1/admin/projects/:id`) and asks for the
  project's name to be typed, an organization with projects cannot be deleted until they are gone. Notices are
  toasts that hide after 5 s; errors stay. `GET /api/v1/admin/server` (operator only) says what the server offers:
  local or central mode, snapshots, the connection test and its public address, so the UI shows principals only
  in central mode and snapshots only where the server can make them. A key's plaintext is shown once in the
  dialog that made it; agent setup can make a read key and fill it into the Claude Code command, `.mcp.json`
  (the same shape as `kg mcp-config`, with the code graph beside it when paired) and a generic form, and
  "Check connection" calls `tools/list` over MCP with that key, as the agent will; without a fresh key the
  snippets name `KG_API_KEY`. The combined skill is shown from `skills/code-and-knowledge/SKILL.md` at build
  time. Snapshot download goes through the browser with the operator's header; upload shows progress and the
  import report (records, media, vectors kept and dropped, segments queued for re-embedding). Loading with
  "replace" deletes the project here first, keys and pairing included; the page says so as soon as it is ticked.
- **D-094 · 2026-12-15 · Sources: disk paths only for the operator of a local server, routes switched with a root patch, counts per source.**
  A source whose root names the server's own disk (a folder, an upload or channel `root.path`, or a git URL that
  is not a plain remote `https`, `ssh`, `git` or `user@host:path` address) can be added or switched to only by the
  operator of a local server; a project key, and anyone on a central server, gets 403, so a project admin cannot
  read the machine's files or reach git's `ext::` transport or an option disguised as a URL, and the clone puts
  `--` before the URL. `GET /api/v1/admin/server` says `localPaths`, and the UI offers the local routes only when
  it is true. Roots are a flat object of trimmed strings. `PUT /sources/:id/route` takes an optional `root` patch
  (an MCP server address, say) and drops the old credential whenever the route changes or a new secret comes, so a
  token never follows a source to another route and an MCP sign-in never reuses a REST token as OAuth state; the
  ingested artifacts, cursor reset and partial fields follow D-030. The MCP server address is `root.mcpUrl`, with
  `root.url` still read for older sources. `GET /sources` gives each source its artifact and segment counts
  (`countBySource` on the store) when the caller is not a central-mode viewer, so a remove can say what goes.
  An upload source with no product collects every document uploaded to it in one folder, so each upload adds to
  the ones before. The add form never prefills a secret, the token box is a password field, and the sign-in page
  opens only if its address is http or https.

- **D-095 · 2026-12-15 · Status pages: a paged artifact list filtered by the viewer, one source's status, job counts per state.**
  `GET /api/v1/artifacts` lists what the caller may read (filtered with `canSee` before paging, so the total
  counts only readable items), newest first, by `source`, `kind` (a lowercase name, else 400; one no artifact has matches nothing)
  and title words `q`; each row is the artifact's id, source, kind, title, address, version, status, authority,
  last change and whether it holds a media file, never its body or ACL. `GET /api/v1/sources/:id/status` gives
  the source (schedule, last sync and error, partial fields, whether a credential is held), per-state tallies of
  its sync and media jobs, the open sync job if any, and, for callers who are not central-mode viewers, its
  counts and its artifacts by kind and segments by modality (`sourceBreakdown` on the store, counted as
  `countBySource`), so a viewer never learns how much there is that they cannot read. `GET /jobs` adds `counts`
  per state under its kind and source filters, for the state tabs. Every count in the UI opens the list it
  counts. The demo server runs a job runner with a fake six-second sync, so a sync can be followed in the cloud.

- **D-096 · 2026-12-15 · Ask and search: whitelisted filters, sources kept when ask widens, feedback scoped, a reader that opens at the citation.**
  `/api/v1/ask` and `/api/v1/search` pass only named filters to the ranker: `sourceIds`, `repos`, `kinds` (lowercase
  names), `asOf` (an ISO date, else 400) and `history` (a boolean, else 400); ask adds `budgetTokens` and `anchors`,
  search a bounded `limit` and `offset`. When ask widens a thin first pass it keeps the sources asked for, as it
  keeps the viewer; kind and repo are still dropped by design, so the UI offers a kind filter only for search.
  `/api/v1/feedback` takes a query id only if it is one of the project's recent queries, else 404, like the MCP
  tool. `readArtifact` says whether the artifact and each segment hold media, each segment's modality, and the
  end of a replaced segment's validity. The Ask page shows each cited passage with its place, status, a warning
  when it should be checked against the code, a "why it ranks" panel (score and its parts) and helpful or not
  marks; every result opens the reader at the cited passage, playing a recording from the cited moment or
  marking the cited region of a picture, with earlier versions shown as a word diff. The demo seeds a recording,
  a picture and an edited page. With the demo's hashing models 23 of the 24 golden questions return a relevant
  item, and each opens at its citation; q08 (large refunds) comes back insufficient and is to be rechecked on the
  Mac with the real models.

- **D-097 · 2026-12-15 · Review feedback across the UI: a grid sign-in background, errors as a headline with details behind an eye, repositories and branches chosen from a token, a phone pass.**
  The sign-in page's moving graph is replaced by a fine grid under a soft glow in the graph colours, strong
  at the top and fading to transparent towards the bottom, with a few cells slowly lit (still when motion is
  reduced). Every error (lists, dialogs, toasts, a source's last sync, a job) shows one short headline: a
  known cause in plain words, else the message's first clause; an eye button shows the whole message parsed
  into a list (sentences, clauses, causes, the request's status and path) on hover or focus, and pins it on
  click, with a copy button; when the headline is the whole message there is no eye. A job's detail lays the
  list out in place. Adding a GitHub source, or a git source over https, lists the repositories the typed
  token can read (`POST /sources/github/repos`, then `/sources/github/branches` for a git source's branch);
  the token is used for those calls only, never stored or echoed, and GitHub's refusals come back as short
  errors without it. A GitHub source takes one owner and toggles its repositories; the fields stay editable,
  so a pasted URL for a public repository still works. Every page was checked at 390 px wide for content
  wider than the screen (none left). The demo answers the pickers with a fake GitHub.

- **D-098 · 2026-12-15 · Decisions page: three views on one page, recorded decisions listed by the server, the date moves the whole page, and one AI mark shared with Cerebro.**
  Decisions, the history of a name and changes over time are tabs of one page, kept in the address. With no
  subject typed, the page lists recorded decisions newest first from a new read route
  (`GET /decisions/recorded`, filtered by scope and date), each with its scope chips, who decided, what else
  was considered and links to what it replaces and what replaced it; with a subject, it shows the timeline
  oldest first, every passage and recorded decision dated, decision wording marked only as a hint, and a
  replaced passage struck through with a link to its history in the reader. Moving the date answers both as of
  that day: a decision replaced only later shows as holding then, and a passage replaced later is not struck
  through. The page never says which version holds now (D-081); it shows dates and what replaced what.
  Recording a decision (write keys only) takes the statement, why, scope, day, who decided, what else was
  considered and which standing decisions it replaces. The change timeline shows counts only, per repository,
  epic or component, weekly or monthly (D-073). When a server has no ledger or verifier, the decision and
  verify routes answer 501 with a plain message instead of being absent. Model output is marked by the
  AI mark that Cerebro also uses (`design/icons/ai-mark.svg`: a mind with an agent in orbit, drawn in the
  same stroke as the other icons, monochrome, always next to words), never a generic sparkle. Content made
  by rules rather than a model does not carry it (design/DESIGN.md, section 5 Icons).

- **D-099 · 2026-12-15 · Interview channel: a conversation of entries listed by the server, recordings kept and played, questions answered beside it.**
  The channel page reads a new route, `GET /channel/posts` (newest first, paged with `before`, at most 100),
  where each entry is already put together: who posted, when, the typed text, the transcript as timed
  moments, attached files, links (an app link when the URL matches a known item), the decision it recorded
  with its scope, and for an answer the question it answered. Entries the key cannot read are left out like
  any other item. A recording is now stored as a blob as well as transcribed, so the page plays it and a
  moment in the transcript seeks to its second. The composer posts text, files (`/channel/files` first),
  links and a microphone recording made in the browser, and can mark the post as a decision with its
  scope; the author's name is remembered in the browser (D-033). Gap and confirmation questions sit in a
  panel beside the conversation, folded on a phone; an answer to a gap question records a decision, and
  "yes, still holds" confirms the proposed one, both seen in the decisions list. The questions are made by
  rules, so they carry a question icon, not the AI mark. In the demo, the seeded voice note is found by ask
  with a citation to its seconds (0:00 to 1:14).

- **D-100 · 2026-12-15 · Verification as a list of checked passages, and ranking weights shown against the defaults.**
  A new route, `GET /verification?state=drifted|verified|unverifiable` (default drifted, paged, at most 100),
  lists the passages the verifier has checked, newest first, with counts per state. Each item carries its
  title, heading path, the passage text, the commit it was checked at, the latest verdict on the whole passage
  and its claims with their own latest verdicts, contradicted claims first. Passages the key cannot read are
  left out, and so are their counts. The store's segment filter gains `verification`, matched in memory like
  the other derived fields. The page has tabs for out of date, matches the code and can't be checked; a claim
  is shown as what it says ("A calls B", "what X does"), with the evidence in plain words and who decided it.
  Only a model or agent verdict carries the AI mark (D-098); a verdict from rules or a person does not.
  "Check again" runs `verify` for the passage, and a write key can record a person's verdict on the passage or
  one claim with a note. The verifier now names a removed method as the method, not its class.
  `GET /rank` and `POST /rank/reset` also return the default weights, so the ranking page shows the weights in
  use against the defaults; learn is a dry run first, showing the held-back score before and after and each
  weight's change, and is applied or discarded from there; reset asks first. The query log lists recent
  questions with their helpful and unhelpful marks (admin keys). The demo seeds eight drifted services checked
  against an older and a current code scan, and a query log from the golden questions asked three ways.
- **D-101 · 2026-12-15 · The code view, and code references that open the node in the code graph.**
  `GET /code` takes a symbol key, a code-graph node id, or a repository and path (with `history` and
  `budgetTokens`), and returns the same ranked, cited pack as `context_for_code` plus the resolved target and
  up to 60 related symbols (a class's members, a member's class). `GET /code/symbols` finds code the project
  knows by name, qualified name or path, filtered by repository and kind, exact names first, paged (at most
  100). `POST /context-for-code` now checks its target and budget the same way and answers 400 for a bad one.
  Every evidence item carries `code`, the code it mentions or changes (at most 12, by symbol key, with whether
  it still exists), and each verified claim carries the code it names. In the UI a code reference shows its
  name (with its package when two share one), ~~links to the node in the paired code graph at
  `<origin of the pairing's MCP URL>/node?project=<remote project id>&key=<symbol key>`, is plain text when the
  project is not paired,~~ is struck through when the code is gone, and opens this app's code view ~~from a
  second button~~ (D-103: from its name; no link into the code graph). The code view has a stable address with
  no organization in it, `/code?key=<symbol key>&project=<project id>` ~~(or `codeProject=<code-graph project
  id>`, matched against the pairing)~~, which goes to the project's code view ~~, so the code graph's node page
  can link back here~~ (D-103).

- **D-102 · 2026-12-15 · Conventions page: a person confirms, rewords, rejects or reopens, per repository.**
  The page lists every mined convention, filtered by repository, in three groups: review rules waiting for a
  person (the reviewers' own words, how many pull requests asked, and examples with the pull request and
  reviewer), the project's rules (confirmed review rules and counted commit rules with their share of
  commits), and, folded away, what a person said is not a rule. A waiting rule can be confirmed in the
  reviewers' words or reworded first (at most 300 characters), or rejected. A verdict given by mistake can be
  reopened (`verdict: "reopen"` on `POST /conventions/:id/review`, and `kg conventions reopen`), which makes
  it a candidate again that mining may replace. Commit rules are counted from history, so they can be rejected
  or reopened but not confirmed or reworded (400): a reviewed rule is never re-mined, so its count would stop
  following the history. Mining no longer counts a rule a person already reviewed as new, so "mine again"
  reports only what is new. Nothing here carries the AI mark (D-098): commit rules are counts and review
  rules quote reviewers; the embedding model only groups similar comments. Every page in the navigation is
  now built, so the placeholder page is gone and an unknown page is "not found". The demo mines two
  repositories with different habits (ticket key first; Conventional Commits) and recurring review asks.

- **D-103 · 2026-12-15 · No links into the code graph's UI; the two products meet through MCP.**
  Shubham's call: no specific connection between the two UIs for now; an agent uses both products' MCP
  servers for code intelligence. So nothing in this app points to a Cerebro page: a code reference opens this
  app's own code view, the code view has no "open in the code graph" button, the header shows the pairing as
  a status (for the operator it opens this app's pairing page), and the pairing page no longer opens the code
  graph. The stable address `/code?key=<symbol key>&project=<project id>` stays, for copied links; the
  `codeProject=` form, which only Cerebro's node page would have used, is gone. The pairing itself (MCP URL,
  remote project, stored key, connection test) and every MCP and API route are unchanged. Supersedes the UI
  link parts of D-092 and D-101; Cerebro needs no node page for this app.

- **D-104 · 2026-12-15 · The UI shows the name "Charles", and the header's states drop the green-dot pills.**
  Shubham asked for the app name in the header to be "Charles", and found the header's green-dot status pills
  out of keeping with the design. The display name lives in one place, `packages/web/src/brand.ts`
  (`APP_NAME`), read by the sidebar brand, the sign-in page and the browser tab title (Vite fills
  `%APP_NAME%` in `index.html`); no package, module or identifier is renamed (rule 1). The header's states
  are plain icon and text with no pill or dot: the API is a quiet pulse icon with its version in the tooltip,
  and only when it stops answering does it take colour, saying "API down"; the code-graph pairing is an icon
  and "Code graph" (for the operator, a link to the pairing page), or "Pair code graph" / "No code graph" in
  muted text. Cerebro is changing its header the same way so the two match.

- **D-105 · 2026-12-16 · The UI review fixes made in the code graph apply here too: own dropdowns, one scrollbar, item pages, short ids, names that open their pages.**
  Shubham reviewed the code graph's UI and asked for the same fixes in this one. Every picker is now one
  `Select` (`packages/web/src/ui/Select.tsx`, the code graph's, with a several-at-once mode): no native
  `<select>` is left, and a picker opened in a dialog sits above it, fully in view, and closes on Escape
  without closing the dialog. Fields in a row line up at the top. A dialog scrolls only its body, with the
  title and buttons fixed; pages scroll only in the main panel, so code blocks, transcripts and the question
  panel no longer carry a scrollbar of their own. Tables go by the width of their card (a container query), so
  beside an open sidebar on a tablet they drop the same columns as on a phone; tab rows wrap; a file path keeps
  its file name and line and cuts its start. Long list-and-detail pages became a list and a page per item:
  `verification/:segmentId` and `conventions/:conventionId`, and Ranking has Weights and Query log tabs.
  Addresses and labels show the first 8 hex characters of a generated id (`lib/ids.ts`); organizations,
  projects, sources and conventions are matched against the loaded lists, everything else through the new
  `GET /api/v1/resolve?kind=&id=`, which answers only for what the key can read (a hidden item is a 404 like
  a missing one, two matches a 409) backed by `KnowledgeStore.findIdsByPrefix`. An old link with a full id
  still opens and the address switches to the short form; an id that finds nothing shows "Page not found".
  `GET /verification` takes `segment=` for one passage's page. Names on the overview, organization, project,
  job, source and item lists open their pages, as links, not only through the "…" menus.

### Local setup

- **D-106 · 2026-12-16 · Data lives outside the repository; `kg` reads the checkout's `.env`.**
  Shubham is setting the product up on his Mac and wants his data to survive any amount of work in the
  repository. Docker Compose kept Neo4j's files in `./data` inside the checkout (lost with `git clean -fdx`, a
  fresh clone or a removed worktree), while the CLI and the worker defaulted to `~/.knowledge-layer`, and the
  CLI never read `.env`, so a password or data folder set there reached the database but not the server.
  Now Compose defaults to `${HOME}/.knowledge-layer` too and publishes Neo4j on 127.0.0.1 only;
  `.env.example` leaves `KG_DATA_DIR` unset; `kg` lays the checkout's `.env` under the shell's environment
  (the shell wins, `packages/cli/src/local-setup.ts`); `kg init` and `kg serve` warn when the data folder sits
  inside a git checkout; and a leading `--` (passed through by `pnpm cli -- ...` in pnpm 10) is ignored. The
  step-by-step Mac guide, with backups, the master key, updates and a clean reset, is `docs/local-setup.md`.

- **D-122 · 2026-12-23 · Ship the server as an image; models stay native.**
  `docker/server/Dockerfile` builds `ghcr.io/shubhamcodess/charles` (renamed 2026-12-24 from `knowledge-layer`; `KG_IMAGE` overrides it) (the CLI and its production
  dependencies, packs, skills, git) and `deploy/docker-compose.yml` runs it beside Neo4j with the same container
  names, ports and data folder as the source setup. The worker and Ollama stay native (no Metal GPU in Docker on
  macOS) and are reached at `host.docker.internal`. The data folder is mounted at the same path inside the
  container because the server hands file paths to the worker. A local server may listen on `0.0.0.0` only with
  `KG_HTTP_PUBLISHED_ON_LOOPBACK=true`, a promise that the host publishes the port on its loopback address
  (Compose: `127.0.0.1:8790:8790`); with it, requests from the Mac are still the operator's. Images are built and
  pushed from the Mac with `scripts/publish-image.sh` (arm64 and amd64), not from Actions. Guide: `docs/docker.md`.

- **D-121 · 2026-12-17 · Compare a personal pilot without changing the index.**
  Source-scoped Ask links carry page and token budget, never an instruction to fetch live.
  A separate explicit action reads the opted-in page body transiently. Live passages have
  no indexed-reader or feedback actions. The demo serves a synthetic warehouse policy
  (15 minutes indexed, 30 minutes upstream). Sync its source to publish the new revision;
  restart the in-memory demo to repeat. Other demo sources remain simulated.

- **D-120 · 2026-12-17 · Separate run metrics from indexed evidence.**
  Show local last-success counts, configured scope, inventory time and incomplete fields on
  source detail. Report checkpoint presence, never its contents. Central status omits these
  metrics. The reader's indexed preview uses current authorized passages only and reports
  page-local token totals. History stays in reading view; no additional source calls.

- **D-119 · 2026-12-17 · Poll changes during a paused REST import.**
  `kg sync <sourceId> --delta` uses the original enumeration start or the last independent
  watermark in a valid encrypted Jira Cloud or Confluence REST checkpoint. This does not
  advance the backfill token, extend its expiry, reconcile deletions or mark a source ready.
  Run ordinary sync to resume the import. Legacy tokens without a start time still resume.
  Do not run simultaneous writers; the running-job check is not a distributed lease.

- **D-118 · 2026-12-17 · Bind Atlassian sync progress to processing versions.**
  Bump the relevant parser, redaction or segmentation revision in `processingVersions` when
  processing semantics change. Unversioned or mismatched sources restart enumeration on next
  sync. Reparse local exports; remote routes refetch within scope. Bind encrypted continuations
  to the fingerprint, publish the source marker only on success and retain unchanged vectors.
  A transform change alone must not transfer a shared artifact to a different owner. Model-only
  changes remain local re-embedding work. This is not generation-wide rollback.

- **D-117 · 2026-12-17 · Separate scheduled local Confluence inventory from content refresh.**
  Default to inventory on every sync. Only unfiltered REST spaces and trees with an explicit
  interval, a cursor and recent successful inventory may skip reconciliation on local scheduled
  runs. Manual, full and central syncs retain inventory. Queue stronger requests behind earlier
  weaker jobs. A delta never refreshes inventory age. Moves and deletions can lag until inventory.

- **D-116 · 2026-12-17 · Stage live Atlassian document replacements.**
  Prepare changed embeddings before switching the artifact, segment history, links and native
  vectors. Compare the previous artifact under lock and preserve current ledger assessments.
  Hide permission changes from central readers before inference; failure must not restore access.
  Fence tombstones against the same revision. External vectors are written before graph publication
  and may leave unused points on failure. Initial ingestion, claim extraction and generation-wide
  rollback are separate. Verify the transactional contract on isolated Neo4j before rollout.

- **D-115 · 2026-12-17 · Resume Confluence content, restart inventory.**
  Save opaque REST cursors, processed counts and optional totals under the encrypted backfill
  binding. Keep offsets transient. Repair missing or pending pages with scoped CQL before
  reconciliation. Only the main listing advances the watermark. Reuse another source's live
  page for inventory checks only with matching project, explicit site, route and credential.
  This does not provide atomic generation switches or multi-owner deletion tracking.

- **D-114 · 2026-12-17 · Separate Jira Cloud backfill from the incremental cursor.**
  For initial REST searches only, encrypt the continuation, newest timestamp and partial fields
  after page processing. Bind to source scope and credential identity, expire after one hour,
  and omit from snapshots. Rejected resumes restart on retry. Compare the source document
  under lock before publishing progress. Board and Data Center offsets are not checkpoints.
  This fences source metadata, not individual artifact writes or whole index generations.

- **D-112 · 2026-12-17 · Personal single-page reads are opt-in and transient.**
  In local mode only, an operator can set `root.liveRead` to the string `true` on a REST-token
  Confluence source with `scopeMode=single`. Use `kg ask PROJECT "question" --source SOURCE --page 42 --mode live`
  or pass `sourceIds: [SOURCE]`, `pageId: "42"` and `mode: "live"` to HTTP or MCP. `auto` only
  considers a missing exact page after an insufficient local pass. `local_only`, historical reads,
  central viewers and ambiguous sources never use the provider. No project content or cursor writes;
  429 cooldowns are shared with sync. Four transport attempts maximum, six-second response deadline.
  Existing in-flight inference may finish after timeout. Live results cover page body, not comments or images.
- **D-113 · 2026-12-17 · Stream MCP results and delay the sync watermark.**
  MCP streams documents and follows declared tokens or offsets. REST Jira `projectKey` and `boardId`
  narrow JQL; board reconciliation requires a complete, consistent count. Board membership is re-read
  on every sync. Advance the final Atlassian cursor only after embedding and post-processing. Retry
  pending artifact writes. `lastRun` is a single run's counters and partial fields, not proof of a
  complete replica. Old offsets can still drift. The hosted v2 tool map needs live confirmation.

- **D-110 · 2026-12-17 · Single-page pilots are explicit source bindings.**
  New Confluence forms default to `scopeMode=single` with a positive numeric page ID. Without a mode,
  `pageId` retains tree semantics. REST and MCP direct reads skip search, inventory and cursor updates.
  Use a separate source for a different pilot scope. MCP discovery requires one matching site.
  REST pilots with media enabled read up to eight referenced images (8 MiB each), distinguish OCR
  from visual interpretation and reuse matching active image evidence. Downloads still occur to check
  bytes. OCR identity falls back to the processor class when no model identifier is supplied.
- **D-111 · 2026-12-17 · Reuse query vectors, not answers.**
  The local ranker caches up to 128 exact project/model query vectors for 60 seconds, including
  in-flight calls. Every retrieval checks visibility again. Read candidate metadata in batches of 80,
  retain filters on retries, and enforce the estimated evidence budget even for the first item.
  No query-time use of a shared sync credential. Linked-caller authorization is still required for live reads.

- **D-107 · 2026-12-17 · Measure upstream reads separately from local retrieval.**
  The Atlassian baseline uses real REST connectors with local fixtures, the memory store and fake models.
  Count repeated sync reads separately from embedding work and traffic during questions. Set
  `KG_EVAL_TIMINGS=1` for the Jira fixture's single-run timings. The no-fetch assertion guards the
  local ranker, not a future live coordinator. The benchmark measures 20 warmed questions; graph
  time is included in parallel recall, and repeated passes accumulate per question.

- **D-108 · 2026-12-17 · Opt in to site namespaces; keep legacy ids until reviewed.**
  Use a stable `root.siteId` for new bindings. Preview existing artifact collisions without changing
  the database. Partial restrictions are unknown to central readers even with a wildcard key.
  A route change increments the source generation. Legacy history migration is not automatic.

- **D-109 · 2026-12-17 · Defer throttled syncs using the existing job queue.**
  Sync REST and MCP requests share a stored cooldown per site origin. Only the current job claim
  may requeue itself. Real Neo4j and vendor limits still require integration validation.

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
| `@kg/ledger` | Recorded decisions and their supersession, the decisions timeline, claims, verification, conventions |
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

### Native Atlassian integration: foundations

- [x] Measure Confluence repeat sync and Jira local retrieval (D-107).
- [x] Exercise exact-page REST and MCP reads, attachment reuse and changed bytes with fixtures (D-110).
- [x] Preserve retry scope, batch artifact reads and bound local vector reuse (D-111).
- [ ] Validate inherited permissions, complete rich-page pilot and model-specific OCR reuse on approved data.
- [x] Wire opt-in personal exact-page reads, streamed MCP, board scope and last-run counters (D-112, D-113).
- [x] Resume initial Jira Cloud searches, check child pagination and bound model-only rebuilds (D-114).
- [x] Resume cursor-based Confluence content and repair missing inventory pages (D-115).
- [x] Stage replacement documents and conditionally publish Atlassian tombstones (D-116).
- [x] Separate scheduled local content refresh and inventory frequency (D-117).
- [x] Version Atlassian processing and bind resumable syncs to the processing fingerprint (D-118).
- [x] Poll independent deltas during paused cursor-based REST backfills (D-119).
- [x] Show local sync metrics and current indexed passages in the existing web UI (D-120).
- [x] Connect source-scoped Ask, indexed preview and explicit live comparison in the demo (D-121).
- [ ] Validate hosted tool discovery, per-caller central authorization, real Neo4j and real model behavior.
- [ ] Complete resumable backfill, versioned reprocessing, rollback and durable scope coverage before rollout.
- [x] Opt-in site identity, migration preview, scope generations and partial restriction handling.
- [x] Shared 429 cooldown, retry cancellation and claim-checked deferral for sync jobs.
- [ ] Validate real site permissions, legacy mapping, cross-process cooldowns and quota dimensions.

Tick items as they land (`- [x]`). Items marked **(Mac)** need real models or the user's machine and
cannot be completed in the cloud build environment; their code paths are built and tested with fakes.

### Phase 0 — Spikes and the yardstick

- [x] Evaluation harness: corpus loader, golden-question format, metrics (recall@k, nDCG@10, MRR, freshness violations, tokens, latency), ablations
- [x] Seed golden set on a synthetic estate (checked into `eval/`), runnable in CI with fakes
- [x] Public corpus importer for Apache Kafka (code, KIPs, Jira, PRs): `pnpm import:kafka` (D-085); tested on hand-made samples, code part run on the real repository
- [ ] Full Kafka import with KIPs, Jira and pull requests **(network to cwiki.apache.org, issues.apache.org and GitHub's API; a GitHub token)**
- [ ] 50–100 hand-written Kafka questions with labelled answers **(human)**
- [x] Benchmark script (`pnpm bench`): embed speed (run once with `KG_EMBED_DIMENSIONS=768` and once with `256`), reranker latency on 50 pairs, decision latency, Docling pages/min (`--pdf`), Whisper speed (`--audio`), ingest and vector query time for N segments (`--store neo4j --segments 100000`)
- [x] Run the benchmark on the M4 Pro and record numbers in §6 **(Mac)**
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
- [x] Same exit test with real models **(Mac)** (2026-12-11: nDCG@10 0.886 vs 0.702 BM25 and 0.767 vector; R@20 1.000 vs 0.750 and 0.990)
- [ ] Exit test: 200-link audit ≥ 0.9 precision for lexicon and git chain **(human + real data)**
- [x] Exit test: p95 `ask_context` < 3 s **(Mac)** (2026-12-11: 1.7 s on Neo4j with real models, was 5.5 s; D-078)
- [x] Exit test: second sync after a few edits touches only changed segments

### Phase 2 — Decision ledger and interview channel

- [x] ~~Decision candidate detection (Decision Maker yes/no + pack hints)~~ removed (D-081)
- [x] ~~Targeted extraction with a fixed schema (Ollama)~~ removed (D-081); scope of recorded decisions resolved against the lexicon
- [x] ~~Supersession: overlapping scope + similarity → three-way check → auto-apply or ask~~ replaced by supersession the recorder names (D-081)
- [x] Decisions timeline for agents: every version, dated, with decision wording flagged (D-081)
- [x] Bitemporal decision history, reverts
- [x] Interview channel API + CLI: text, attachments, links, exports, recorded audio (transcribed locally)
- [x] Gap and confirmation questions in the channel, confirmed answers become decisions
- [x] MCP tools: `record`, `decisions`, `history`, `conventions` (`conventions` lists what exists; mining is Phase 5)
- [x] Exit test (fakes), redefined by D-081: on 30 seeded decision chains the timeline holds every version ≥ 90 %, in decision order, the version that held on a past date is the last one shown ≥ 90 %, and no plain page is flagged as decision wording
- [x] Same exit test with real models **(Mac)** (2026-12-11: every version 100 %, in order 100 %, as-of 100 %, plain pages flagged 0; `ask_context` current first 73 %)
- [x] Ten histories in free prose added to the exit test, same bar (D-083; with fakes 100 % on every timeline check)
- [ ] The prose histories with real models **(Mac)**

### Phase 3 — Verification and agentic retrieval

- [x] Claim extraction from relational statements about code entities (rule-based, D-059)
- [x] Structural checks against the paired code graph (exists, calls, publishes, config, routes)
- [x] Relation queries checked against the code graph's source and run on a graph of the same shape (`packs/code-graph.yaml`, D-084)
- [ ] Relation queries run against a live code-graph server, `kg verify --all` on a paired project **(Mac)**
- [x] Behavioural pre-check (three-way) with code read from the code graph
- [x] Verification cache per claim and commit; feeds priors; staleness signals
- [x] `verify` and `feedback` MCP tools; agent write-back
- [x] Check-and-retry (CRAG-style) in `ask_context`
- [x] Snapshot export/import with model-version check and background re-embed
- [x] Exit test (fakes): ≥ 80% of planted stale facts found, < 10% false alarms; imported snapshot scores the same
- [x] Same exit test with the real Decision Maker, including behaviour changes stated as numbers **(Mac)** (2026-12-11: 40/40 found, 0/60 false alarms, behaviour 10/10 with the NLI verifier, D-077)

### Phase 4 — Images, then audio and video

- [x] Diagrams as source (draw.io, PlantUML, Mermaid) parsed exactly (D-066)
- [x] Images: OCR + vision description (fixed schema) + image embedding; diagram labels linked to code; arrows → claims (D-069; labels link through the lexicon like any text)
- [x] Audio: VAD + Whisper + diarization → moments (30–90 s) (D-068; VAD and diarization run in the worker, checked on the Mac)
- [x] Video: keyframes on scene/slide change, pHash de-dup, OCR on screen shares, captions only for slides/diagrams, deep links to timestamps (D-069, D-071)
- [x] Spoken decision wording flagged in transcripts (D-070, D-081)
- [x] Exit check with fake models: every medium read, meeting answers cited at the right moment (§6)
- [ ] Exit test: diagram and meeting questions within 10 points of text questions **(Mac)** (2026-12-11, real files (D-079): diagram and picture gap 0.000, meeting gap 0.369; every meeting answer at the right moment, ranked second behind the design page)
- [ ] Whisper diarization on an English-plus-Hindi meeting, and the Hindi decision cues **(Mac)**

### Phase 5 — Scale and team use

- [x] Convention mining from commits (counted) and reviews (clustered, confirmed by a person) (D-072)
- [x] Business change timeline (epics and components over time, PR volume per service) (D-073)
- [x] Learning-to-rank from logged judgments (D-074)
- [x] Central server mode; per-user source permissions (ACL filtering) (D-075)
- [x] `VectorStorePort` for Qdrant beyond ~10M segments (D-076); LanceDB adapter left for later
- [x] Jobs left running by a stopped process reclaimed by lease, several runners safe on one store (D-086)

### Phase 6 — User interface

Status: 6a and 6b built (D-088 to D-091); 6c built (D-092); 6d built (D-093); 6e built (D-094); 6f built (D-095); 6g built (D-096); review feedback applied (D-097); 6h built (D-098); 6i built (D-099); 6j built (D-100); 6k built (D-101); 6l built (D-102); no links into the code graph's UI (D-103); the name Charles and calmer header states (D-104); the code graph's review fixes (D-105). The UI uses the code
graph's design system (`design/`, a copy of Cerebro's) and its stack, so the two products look and work like
siblings (Cerebro's NORTHSTAR §17k, parts 9a to 9i). Each part is built on its own branch and checked on its
own, in order; `pnpm --filter @kg/web demo` runs the app on sample data.

**What the UI is for:** run the product without the CLI (organizations, projects, keys, sources and their
three Atlassian routes, syncs), see what an agent sees over MCP (ranked, cited evidence, decision timelines,
verdicts), and give people a place to tell the project what they know (the interview channel, with a
microphone). **Not in the UI:** a chat model or assistant answering questions (D-003: the coding agent is the
agentic part; the interview channel is people posting, not a bot), summaries written by a model (D-002),
editing segments or the graph, a Cypher console (Neo4j Browser on `:7475` covers raw queries).

**Rules that carry over:** the viewer always comes from the signed-in key and "not readable" looks exactly like
"not found" (CLAUDE.md rule 6); secrets are never shown back (a credential's value never, an API key once, at
creation); ingested content is shown as source content, never rendered as live HTML (sanitised, no scripts,
links shown as links); every citation opens its exact place (heading, page, line, commit, image box, or the
second of a recording, D-071); nothing is hidden to look tidy (an `insufficient` answer shows what was tried,
superseded decisions and drifted facts stay visible and marked, long lists page with "N more"); dates are
absolute and every view that can take `asOf` shows which date it is on; the UI ships inside `kg serve` on the
API port (`8790` by default) with no extra service.

**Shared with the code graph's UI (Cerebro), so the two feel like one family:**
- Same shell: the same layout, organization and project switcher, navigation pattern, sign-in screen, and
  loading, empty and error states, built from the same component kit and style guide. Same names for the same
  things (Organization, Project, Keys, Agent setup, Jobs).
- Same sign-in model: an operator token that is open when unset, like Cerebro's admin token (6a); in central
  mode a person signs in with their own key, whose principals decide what they see.
- Same agent setup panel: MCP URL and headers for common agents, the key shown once, and the combined skill
  (`skills/code-and-knowledge/SKILL.md`) offered from both products.
- Where they meet: when a project is paired with a code-graph project, every code reference (class, method,
  endpoint, config key, topic, service, file) links to that node's page in Cerebro's UI, opened by symbol key
  (D-023) on the origin of the pairing's MCP URL (Cerebro serves its UI and `/mcp` on one port). Cerebro's UI
  can link back to the knowledge view for a node (6k). The two stay separate apps on separate servers (D-001).

#### UI parts, in build order

**6a. Admin API and operator sign-in (backend).** Today organizations, projects, keys, the code-graph
pairing, snapshots and learned ranking exist only in the CLI; every REST route is scoped to one project's key.
- Scope: `KG_ADMIN_TOKEN` operator token (open on a loopback host when unset, required otherwise; in central
  mode required) for `/api/v1/admin/...`: organizations (list, create, delete), projects (list, create,
  delete, describe), API keys per project (create with scopes and principals, list, revoke; plaintext only in
  the create response), code-graph pairing (pair, unpair, test the connection; key never returned),
  credentials per project (list kind, label and use, never the value; delete when unused); project-scoped
  routes accept the operator token plus a project id as well as a project key; an OpenAPI document for every
  route (`GET /api/v1/openapi.json`) that the UI's client is generated from.
- Done when: a project can be set up, keyed and paired with REST alone, each new route has a test, no response
  or log contains a secret (tested), the OpenAPI document lists every route, `pnpm test` passes.

**6b. Media, jobs and sign-in API (backend).** Today citations to pictures and recordings carry a blob id and
a `#t=` time, but nothing serves the blob; the job list has no paging, filters or controls; MCP sign-in for
Atlassian runs only through the CLI's loopback browser flow.
- Scope: `GET /api/v1/blobs/:id` with range requests (audio and video seek) and keyframe images, checked with
  `canSee` like the artifact it belongs to; jobs paged and filtered by state, kind and source, with cancel for
  queued jobs and retry for failed ones, showing attempts, `notBefore` and the lease (D-082, D-086); a source's
  sync history and last error; MCP SSO sign-in over HTTP (start returns the provider's address, the callback
  lands on the API port, the refresh token is stored encrypted as today); learned ranking (`rank show`,
  `learn` as a dry run, `apply`, `reset`); snapshot export (download) and import (upload) with the
  model-version check; the query log per project (tool, query, time, result ids, helpful and unhelpful) for
  the feedback view.
- Done when: a video citation plays from its second in a browser, a failed job can be retried and a queued one
  cancelled over REST, an Atlassian MCP source can be signed in to without the CLI (tested against a fake
  OAuth server), each route has a test, `pnpm test` passes.

**6c. App shell.** Same as Cerebro's 9b (D-092).
- Scope: frontend package (`packages/web`, no product name in it), built into `kg serve` and served from the
  API port; sign-in with the operator token or a project key; organization and project switcher; routing;
  shared loading, empty and error states; API client generated from 6a's OpenAPI; the project's pairing shown
  in the header with a link to the paired Cerebro project.
- Done when: `kg serve` serves the UI, sign-in works with and without an operator token and with a project key,
  a user moves between organizations and projects, the frontend build runs in `pnpm build`.

**6d. Organizations, projects, keys and agent setup.** Mirrors Cerebro's 9c and 9e.
- Scope: create, list and delete organizations and projects (delete behind a confirmation that names what goes);
  keys with scopes and, in central mode, principals (plaintext shown once, with copy), list and revoke;
  pair and unpair the code graph with a connection test; agent setup panel (`kg mcp-config` output, MCP URL and
  headers, the combined skill); snapshot export and import with the model-version result shown.
- Done when: a project can be created, keyed, paired and connected to an agent that lists its 13 tools, from the
  UI alone.

**6e. Sources, with the three Atlassian routes.**
- Scope: add a source of each kind (git, GitHub, Confluence, Jira, folder, upload, channel) with its roots and
  schedule; for Confluence and Jira pick the route: REST token (Cloud email plus API token, or Data Center
  PAT), MCP with SSO sign-in (6b), or export upload (zip of HTML or Word, CSV or XML, with upload progress);
  switch a source's route without losing what it ingested (D-030); show `partialFields` and the lower authority
  a partial route gives; GitHub PAT entry with the scopes it needs (D-031); sync now, full resync, remove a
  source with the counts it removes.
- Done when: each kind and each Atlassian route can be added, signed in to or uploaded, synced and switched from
  the UI, using fake servers in tests; no form ever shows a stored secret.

**6f. Ingestion status and jobs.** Mirrors Cerebro's 9d.
- Scope: project overview (`knowledge_overview`) and per-source status (`ingest_status`: counts by kind and
  modality, last sync, last error, media queued); job list with live state (`queued`, `running`, `done`,
  `failed`, `cancelled`), attempts, backoff and lease, cancel and retry (6b); media jobs per file; the
  resource governor shown (one heavy job at a time, interactive first).
- Done when: a sync can be started and followed to the end, a failed media file shows its error and can be
  retried, and each count links to the list it counts.

**6g. Ask and search with citations.**
- Scope: ask (`ask_context`) and search (`search_knowledge`) with filters (kinds, sources, repos, time,
  `asOf`); results as cited evidence with the score breakdown (rerank and each prior), `needsVerification`,
  status and verification state; `insufficient` with what was tried; artifact reader (`read_artifact`:
  heading, paging, version history with what changed); pictures with the cited box drawn, recordings that
  play from the cited second with the transcript beside them, diagrams with their labels; helpful and
  unhelpful marks that send `feedback`.
- Done when: on the eval synthetic estate every golden question's answer opens at the cited place, and a
  recording citation plays from its time.

**6h. Decisions and history.**
- Scope: the decisions timeline (`decisions`) per scope with every version dated, decision wording flagged as a
  hint (D-081, D-083), recorded decisions and what they supersede; record a decision (statement, rationale,
  scope, deciders, alternatives, supersedes) on a write key; `history` of a topic as of any date; the change
  timeline (`changes`: epics and components over time, PR volume per service, counts only, D-073).
- Done when: on the 30 seeded decision chains the timeline shows every version in order, and moving the date
  shows the version that held then.

**6i. Interview channel: chat and microphone.**
- Scope: a conversation view of the project's channel; post text, links and attachments (`/channel/files`
  then `/channel/posts`); record with the microphone in the browser and post the audio, which is transcribed
  locally (Whisper, English with some Hindi); mark a post as a decision with its scope; the gap and
  confirmation questions with answer boxes, where a confirmed answer becomes a decision; every entry shows its
  author (D-033).
- Done when: a recorded voice note posts, comes back as a transcript, and is found by ask with a citation to
  its second; an answered confirmation question appears in the decisions timeline.

**6j. Verification, feedback and ranking.**
- Scope: claims per segment with their verdicts (`supported`, `contradicted`, `insufficient`) and the commit
  they were checked at; the drifted and contradicted list; run `verify` for a segment or claim; record a
  verdict on a write key; the query log with helpful and unhelpful marks; learned ranking weights against the
  defaults, learn as a dry run with the eval before and after, apply and reset (6b).
- Done when: on the planted stale facts the drifted list shows each one with the code it was checked against,
  and a weight change shows its before and after before it is applied.

**6k. Code view.**
- Scope: `context_for_code` for a code-graph node id, symbol key, or repo and path: everything known about
  that code, ranked and cited; code references on every page open this view; a stable address for this view
  by symbol key. No links into Cerebro's UI (D-103): agents use both products through MCP.
- Done when: a code reference in an answer opens this view, and the address for a symbol key opens it.

**6l. Conventions.**
- Scope: mined conventions per repository with their counts and examples; mine again; confirm, reject or
  reword the review-mined candidates, which need a person (D-072); confirmed ones shown as the project's rules.
- Done when: a mined candidate can be confirmed or rejected and the change shows in the `conventions` tool.

**Order and why:** 6a and 6b first, because every screen after them reads from them and they need no design.
6c to 6f make the product usable without the CLI (the same order as Cerebro's 9b to 9d). 6g to 6l show the
knowledge itself and depend most on the design.

**Backend gaps the UI needs (all in 6a and 6b):** operator token and admin routes for organizations,
projects, keys, pairing and credentials; an OpenAPI document; a blob route with range requests; job paging,
filters, cancel and retry; MCP SSO sign-in over HTTP; REST for learned ranking, snapshots and the query log;
static serving of the UI in `kg serve` (6c). Nothing is needed on Cerebro's side: the two UIs don't link to each other
(D-103), and agents reach both through MCP.

**Pending input:** whether the two UIs later share a component package (for now each keeps a copy of the
design system, D-092); whether more than one person signs in in local mode (central mode already signs people
in by key).

**Checklist** (tick when the part's done-when passes):

- [x] 6a Admin API and operator sign-in (backend) (D-088)
- [x] 6b Media, jobs and sign-in API (backend) (D-089 to D-091); a video citation playing from its second is checked in a browser on the Mac
- [x] 6c App shell (D-092); checked in the cloud on sample data, still to open on the Mac with real data
- [x] 6d Organizations, projects, keys and agent setup (D-093); checked in the cloud on sample data (created, keyed, paired, an agent key listed 13 tools), still to open on the Mac with real data
- [x] 6e Sources, with the three Atlassian routes (D-094); checked in the cloud against fake servers (added each route, signed in through a fake MCP server, uploaded, switched, removed), still to try against real Atlassian on the Mac
- [x] 6f Ingestion status and jobs (D-095); checked in the cloud with the demo's fake sync (started a sync and followed it to the end, retried a failed media file, followed each count to its list)
- [x] 6g Ask and search with citations (D-096); checked in the cloud with the demo (golden questions opened at their citations, a recording played from the cited moment, a picture region marked, an edited page's diff)
- [x] 6h Decisions and history (D-098); checked in the cloud on 8 seeded chains and 5 recorded decisions in the demo (timeline in order, moving the date restores the decision that held then, a replacement recorded through the dialog), still to see on the Mac with real data
- [x] 6i Interview channel: chat and microphone (D-099); checked in the cloud on the demo channel (a voice note plays and seeks, a fake-microphone recording posts and comes back with a transcript, ask cites the seeded note at 0:00 to 1:14, answered gap and confirmation questions appear in the decisions list), still to see on the Mac with a real microphone and Whisper
- [x] 6j Verification, feedback and ranking (D-100); checked in the cloud on the demo (six planted stale passages each show the commit they were checked at and why, check again and a person's verdict show on the card, a learn dry run shows before and after and the change per weight, apply and reset work), still to see on the Mac
- [x] 6k Code view (D-101, D-103); checked in the cloud on the demo (finding code by name, the view with its ranked evidence and history, code references in answers and verification opening the view, the stable address landing on the view, a removed symbol struck through), still to see on the Mac; no links into Cerebro's UI (D-103)
- [x] 6l Conventions (D-102); checked in the cloud on the demo (two repositories mined, a candidate confirmed, one reworded, one rejected and the change shown by the `conventions` tool and the API, mine again keeps every verdict), still to see on the Mac

## 6. Measurements

### Real models on the MacBook Pro M4 Pro, 48 GB (2026-12-11)

Models: `google/embeddinggemma-2` (rev f9972ac2), `Qwen/Qwen3-Reranker-0.6B` (rev e61197ed; the
first run through transformers in fp16 on MPS, later through MLX, D-078),
`MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli` (rev b3546ea6, D-077),
`mlx-community/whisper-large-v3-turbo` (rev a4aaeec0), `gemma4:e4b` in Ollama 0.40.21 (eb2177adf764),
Docling's cached layout models, RapidOCR. Worker on PyTorch 2.15 with MPS and mlx-lm 0.32, Python
3.12. Store Neo4j `2025.10-community` on 7688. The bench table is from the first run (PyTorch reranker).

`pnpm bench` (in-memory store unless noted):

| measurement | 768 dims | 256 dims |
|---|---|---|
| embed throughput | 68.6 segments/s | 45.7 segments/s |
| rerank 50 pairs | p50 2695 ms, p95 3110 ms | p50 2601 ms, p95 3420 ms |
| decision yes/no on 10 passages | 667 ms | 534 ms |
| ingest + embed 2000 segments | 47.3 s (42/s) | 45.6 s (44/s) |
| vector top-100 over 2000 segments | p50 3.1 ms, p95 3.7 ms | p50 1.6 ms, p95 2.3 ms |
| Whisper turbo (mlx), 12.6 s English speech | 4.0 s (3.1× real time), transcript word-for-word | |
| Docling, 1-page PDF, first call | 29.4 s (includes model load; not a throughput number) | |

256 dims was not faster to embed (the model runs at full size and is truncated afterwards).

`KG_INFERENCE_MODE=real pnpm eval --store neo4j` (24 questions, synthetic estate), first run and after
D-077 to D-079 (scores identical in both, except bm25-only 0.702/0.750/0.691 in the first run):

| system | nDCG@10 | R@20 | MRR | stale wins | p50 ms first → after | p95 ms first → after |
|---|---|---|---|---|---|---|
| full | 0.886 | 1.000 | 0.837 | 1 | 1700 → 519 | 2344 → 579 |
| bm25-only | 0.699 | 0.750 | 0.688 | 3 | 7 → 4 | 9 → 12 |
| vector-only | 0.767 | 0.990 | 0.675 | 4 | 50 → 48 | 70 → 61 |
| no-graph | 0.891 | 0.986 | 0.852 | 0 | 1583 → 509 | 1833 → 552 |
| no-rerank | 0.845 | 1.000 | 0.737 | 1 | 88 → 84 | 122 → 101 |

`ask_context`: ok 100 %, answer in pack 88 %, mean 193 tokens, p95 **5522 → 1680 ms** (target < 3 s).
The first run spent its time in the reranker (32 calls, 46 s over 24 questions, a third of the
questions taking the widened retry) and in a second reranker pass for the relevance gate (20 s).
PyTorch on MPS ran this 0.6B model at about 3,400 tokens/s; MLX with the shared prefix brought the
reranker to 13.5 s and the gate to 6.7 s over the same questions (D-078). Snapshot round trip:
nDCG@10 0.886 → 0.886.

Planted stale facts with real models: first 30/40 found, behaviour negation and number 0/5 each;
after the NLI verifier (D-077) **40/40 found, 0/60 false alarms**, every check type 5/5. Stale page
above the current one in `ask_context`: 38/40 without the code check, 10/40 → **0/40** with it.

Decision chains with real models, before D-081 (extraction by a model, automatic supersession):
current decision first 0 % (reranker as candidate gate), then 17 % with the NLI gate and either
gemma4:e4b, whose structured output looped on whitespace under Ollama 0.40.21, or qwen3.5:9b, which
extracted every version but left supersession to thresholds tuned on fakes; 1 to 7 superseded
decisions shown as current.

Decision chains with real models after D-081 (the redefined exit test: the timeline an agent reads,
no model deciding; 76 s for the run against 12 minutes with extraction):

| check | result |
|---|---|
| timeline holds every version (and the revert commit) | 100 % |
| versions in decision order (chains ingested out of order included) | 100 % |
| as of a past date, the last version shown is the one that held then | 100 % |
| version passages flagged as decision wording | 94 % |
| plain pages flagged as decision wording | 0 |
| `ask_context`: current version's evidence first | 73 % |

The unflagged versions are the "Going forward … instead of …" phrasing, which no pack listed then
(added by D-083); the agent still sees them in the timeline. `ask_context` lost the demotion that automatic supersession
gave older evidence (it was 100 % with fakes before, 77 % with fakes now).

Media questions with real files (D-079; 12 services, 12 rendered diagrams, 12 spoken three-minute
meetings, gemma4:e4b vision, RapidOCR, Whisper turbo via MLX):

| group | nDCG@10 | recall@5 | gap to text |
|---|---|---|---|
| text | 1.000 | 1.000 | |
| diagram | 1.000 | 1.000 | 0.000 |
| picture | 1.000 | 1.000 | 0.000 |
| meeting | 0.631 | 1.000 | 0.369 |

Every meeting answer was found in the right moment with a timed citation (12/12); 47 transcript
moments. Whisper's errors were realistic ("LedgerService" heard as "leisure service", "timeout" as
"time out"). Meetings rank second behind the service's design page, exactly as with the fakes, so the
recording authority question in §7 stands.

Ingestion of real files through `kg sync` and the `kg serve` media job (a PowerPoint deck, a two-page
PDF with a table, a rendered architecture diagram, a 40 s spoken meeting and a 23 s narrated video of
two slides, each holding facts the others do not): 9 passages, all embedded; nine questions, one per
fact, each answered with the right file first and the fact in the top passage (9/9), recordings cited
at 0 s and the slides at 5 s and 15 s; 0.7 to 2.5 s per answer while the server was busy. Docling read
the deck's bullets and table and the PDF's headings and table; gemma4 described the diagram and OCR
read every label. Before D-079 the video lost both slides and one media job failed on an image
embedding; a failed media job was not retried and its file was not sent again by a normal sync (only
`kg sync --full`); a normal sync now queues it again (D-082).

The fake-model run on the same Mac reproduces the plumbing tables below exactly.

Plumbing check with fake models (cloud build machine, in-memory store, synthetic estate, 24 questions,
2026-12-11). These numbers say only that the parts work together, not how good retrieval is:

| system | nDCG@10 | R@20 | MRR | stale wins |
|---|---|---|---|---|
| full | 0.860 | 1.000 | 0.796 | 1 |
| bm25-only | 0.688 | 0.764 | 0.639 | 4 |
| vector-only | 0.740 | 0.955 | 0.666 | 3 |
| no-graph | 0.867 | 0.979 | 0.821 | 1 |
| no-rerank | 0.819 | 0.976 | 0.725 | 1 |

Decision timeline with fake models after D-083 (cloud, 2026-12-11), template and prose columns:

| check | template (30) | prose (10) |
|---|---|---|
| timeline holds every version (and the revert commit) | 100 % | 100 % |
| versions in decision order | 100 % | 100 % |
| as of a past date, the last version shown is the one that held then | 100 % | 100 % |
| version passages flagged as decision wording | 100 % | 11 % |
| plain pages flagged as decision wording | 0 | 0 |
| `ask_context`: current version's evidence first | 77 % | 30 % |

Phase 2 exit test with fake models as first defined (superseded by D-081; 30 template-generated chains of two to four versions; four end in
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
- ~~Phase 2 decision chains with the real extractor and the supersession thresholds~~ (D-081). The ten
  free-prose histories are in the exit test (D-083); run `pnpm eval` with real models and record the
  prose column, above all whether real embeddings still find every version when the question shares
  few words with the text.
- Code-graph relation queries in `packs/code-graph.yaml` were fixed from the code graph's source
  (D-084). Left: turn on `cerebro.mcp.query-graph.enabled` on a local code-graph server, pair a
  project, run `kg verify <project> --all` and spot-check twenty drifted segments; note whether topic
  and route names arrive with `${...}` placeholders unresolved.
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
- Phase 6b in a browser: open `/api/v1/docs`, ask for a media link to a meeting moment and check the
  recording plays from its second; sign in to an Atlassian MCP source through
  `POST /api/v1/sources/:id/signin` with the real provider.

## 8. Open questions

- Is it fine to add a stable `symbolKey` property to code-graph nodes? We work without it by stripping job prefixes.
- Will people who receive a snapshot have the same Confluence/Jira access? If not, per-user filtering comes before sharing.
- Whether the two UIs share a component package instead of each keeping a copy of the design system (D-092).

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
- 2026-12-11 · First real-model run on the M4 Pro: benchmark recorded, Phase 1 retrieval exit test passes; p95 `ask_context` (5.5 s), real decision chains (candidate gate) and real behaviour checks fail; media eval needs real fixture files (§6).
- 2026-12-11 · NLI verifier and decision gate, MLX reranker with a shared prefix, gate skip, real media fixtures, keyframe sampling, Ollama output caps and tolerant parsing (D-077 to D-079): p95 `ask_context` 1.7 s and the Phase 3 real exit test pass; real files ingested end to end; decision extraction with gemma4:e4b remains open (§6).
- 2026-12-11 · Decision extraction moved to qwen3.5:9b with explicit status rules (D-080): every version extracted, supersession thresholds now the open part of the Phase 2 real exit test.
- 2026-12-11 · Decisions are the agent's call (D-081): model extraction and automatic supersession removed, `decisions` returns a dated timeline of every version plus recorded decisions, supersession only when the recorder names it; Phase 2 exit test redefined and passing with real models.
- 2026-12-11 · Failed or interrupted media jobs are queued again by a normal sync, with an attempt limit and backoff (D-082).
- 2026-12-11 · Ten free-prose decision histories in the Phase 2 exit test, scored apart from the templates; edited pages in the eval estate; skill and tool say the decision-wording flag is a hint (D-083).
- 2026-12-11 · Code-graph relation queries checked against the code graph's source and rewritten, `publishes-to` and `consumes-from` added, tested on a Neo4j graph of the same shape; `ANY` routes match every verb (D-084).
- 2026-12-11 · Kafka public corpus importer through the product's connectors, `pnpm import:kafka`; Confluence scopes take extra CQL; estate documents keep absolute times (D-085).
- 2026-12-14 · Running jobs hold a lease renewed by heartbeat; jobs a killed process left running are queued again under D-082's attempt limit and backoff, or failed past it; Neo4j job writes lock before checking (D-086).
- 2026-12-14 · Phase 6 planned as parts 6a to 6l mirroring the code graph's UI plan, with the backend gaps the UI needs (D-087).
- 2026-12-14 · 6a and 6b: operator token and admin routes for organizations, projects, keys, pairing and credentials; OpenAPI document and docs page; media by id with ranges and signed links; jobs paged with cancel and retry, source sync history; MCP sign-in over HTTP; ranking, query log and snapshots over REST (D-088 to D-091).
- 2026-12-15 · 6c app shell: `packages/web` on the code graph's design system and stack, served by `kg serve` on the API port under a strict script policy; sign-in with the operator token or a project key, organization and project switchers, pairing link, overview and system pages, the rest as named placeholders; `whoami` returns scopes, project and pairing; generated API types with a freshness test (D-092).
- 2026-12-15 · 6d admin pages: organizations and projects (create, delete with what goes), API keys (scopes, principals in central mode, shown once, revoke), code graph pairing with a connection test, agent setup with snippets and a live MCP tool check, snapshots download and load; `GET /api/v1/admin/server`; dialogs, toasts, tables and copy fields (D-093).
- 2026-12-15 · 6e sources: add each kind with its roots, route and schedule; Atlassian REST token (Cloud or Data Center), MCP sign-in and export upload; sign in, upload with progress, switch route or replace a token, sync, full resync and remove with counts; partial-route notes; a credentials page; disk paths only for a local server's operator, git clone hardened, counts per source, route switch drops the old credential (D-094).
- 2026-12-15 · 6f status and jobs: jobs page with state tabs and counts, kind and source filters, live refresh, cancel and retry, a job's detail (priority, lease, last sign of life, why it failed); a page per source with live sync, history, media work and counts that open their lists; an items list with search; `GET /artifacts`, `GET /sources/:id/status`, job counts (D-095).
- 2026-12-15 · 6g ask and search: cited evidence with why-it-ranks and feedback marks, strict-filter search with paging, an artifact reader that opens at the citation (recordings from the moment, picture regions, earlier versions as a diff); filter whitelist and checks on ask and search, sources kept on widening, feedback scoped to the project (D-096).
- 2026-12-15 · Review feedback: grid sign-in background fading out at the bottom, errors as a headline with an eye that shows the parsed details, repository and branch pickers from a GitHub token, every page checked at phone width (D-097).
- 2026-12-15 · 6h Decisions and history: recorded list, timeline and history as of a date, record a decision with what it replaces, change counts over time; the AI mark replaces the sparkle (D-098).
- 2026-12-15 · 6i Interview channel: conversation from `GET /channel/posts`, recordings stored and played with transcript seek, composer with files, links, microphone and decision marking, questions answered beside it; the AI mark is now the one shared with Cerebro (D-098, D-099).
- 2026-12-15 · 6j Verification, feedback and ranking: `GET /verification` with out of date, matches and can't-check tabs, claims with their verdicts, evidence and the commit checked at, check again and a person's verdict; ranking weights against the defaults, learn as a dry run, apply and reset, the query log with marks; the verifier names a removed method (D-100).
- 2026-12-15 · 6k Code view: `GET /code` and `GET /code/symbols`, code mentioned by each evidence item and claim, code references linking to the node in the paired code graph by symbol key, a stable address for the view; `context_for_code` checks its target (D-101).
- 2026-12-15 · 6l Conventions: per-repository page to confirm, reword, reject or reopen mined rules; `reopen` verdict; commit rules can't be confirmed or reworded; mining reports only new rules; placeholder page removed (D-102).
- 2026-12-15 · No links into the code graph's UI: code references open this app's code view, the header shows the pairing as a status, the `codeProject=` address is gone; pairing and MCP unchanged (D-103).
- 2026-12-15 · The UI shows the name Charles (from `brand.ts`), and the header's API and code-graph states are plain icon and text, with colour only when the API is down (D-104).
- 2026-12-16 · The code graph's UI review fixes applied: one styled dropdown everywhere, aligned fields, one scrollbar inside the panel, tables that fit their card, item pages for verification and conventions, ranking tabs, short ids in addresses with `GET /resolve`, and names that open their pages (D-105).
- 2026-12-16 · Mac setup guide (`docs/local-setup.md`); data folder outside the repository for Neo4j too, `kg` reads `.env`, data-in-checkout warning, Neo4j on loopback only (D-106).
- 2026-12-17 · Native Atlassian baselines, site identifiers, visibility and sync cooldowns (D-107 to D-109).
- 2026-12-17 · Direct Confluence pilot sources and bounded local evidence retrieval (D-110, D-111).
- 2026-12-17 · Personal live page reads, streamed searches, Jira board scopes and run reporting (D-112, D-113).
- 2026-12-17 · Encrypted Jira Cloud search checkpoints and conditional sync publication (D-114).
- 2026-12-17 · Confluence cursor recovery, pagination checks and scoped gap repair (D-115).
- 2026-12-17 · Conditional document replacement and rollback on failed preparation (D-116).
- 2026-12-17 · Opt-in scheduled Confluence inventory cadence and ordered manual follow-up (D-117).
- 2026-12-17 · Versioned Atlassian reprocessing with stable vector reuse (D-118).
- 2026-12-17 · Manual delta polling without consuming paused REST backfill progress (D-119).
- 2026-12-17 · Source run metrics and indexed passage preview (D-120).
- 2026-12-17 · Scoped retrieval, explicit live comparison and simulated pilot round trip (D-121).
- 2026-12-17 · Review fixes before merging the Atlassian work: contract tests for throttled job deferral and shared site cooldowns (run on real Neo4j too), and a malformed site address now lands in the source's last error instead of escaping before the sync.
- 2026-12-17 · Sources can be edited after they are added: name, schedule and every root field (site address, space, page id, JQL…) through `PATCH /api/v1/sources/:id` and an Edit source dialog; the token and what was read stay, a changed scope restarts the cursor.
- 2026-12-23 · `pnpm lint` works: ESLint 9 with typescript-eslint and react-hooks (`eslint.config.js`, correctness rules only; formatting stays with Prettier). Fixed what it found (an unused import, needless regex escapes, an empty catch, a literal BOM). Web UI: `react-router-dom` 7.6.2 → 7.18.8 for its security advisories.
- 2026-12-23 · Server image and Compose file for running from GitHub's container registry; `KG_HTTP_PUBLISHED_ON_LOOPBACK` for a container that listens on every interface behind a loopback-only port (D-122).
- 2026-12-24 · Server image renamed `ghcr.io/shubhamcodess/knowledge-layer` → `ghcr.io/shubhamcodess/charles`; the name is set once in `scripts/publish-image.sh` and `deploy/docker-compose.yml`, overridable with `KG_IMAGE`. README logo and architecture diagram redrawn.
