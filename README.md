<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/charles-logo-dark.svg">
  <img src="docs/assets/charles-logo.svg" alt="Charles logo" width="120">
</picture>

<h1>Charles</h1>

<p><b>What your project knows, cited, for your coding agents.</b></p>

<p>Charles reads everything a software project knows outside its code (wiki pages, tickets, pull requests,<br>
commits, documents, diagrams and recordings) and gives agents ranked, cited evidence over MCP. Never summaries.</p>

<p>
<a href="LICENSE"><img alt="License: Apache 2.0" src="https://img.shields.io/badge/license-Apache%202.0-4a6a8f?style=flat-square"></a>
<img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-4a6a8f?style=flat-square&logo=typescript&logoColor=white">
<img alt="Node 22" src="https://img.shields.io/badge/Node-22-4a6a8f?style=flat-square&logo=nodedotjs&logoColor=white">
<img alt="Neo4j" src="https://img.shields.io/badge/Neo4j-2025.10-4a6a8f?style=flat-square&logo=neo4j&logoColor=white">
<img alt="MCP: Streamable HTTP" src="https://img.shields.io/badge/MCP-Streamable%20HTTP-4a6a8f?style=flat-square&logo=modelcontextprotocol&logoColor=white">
<img alt="Models run locally" src="https://img.shields.io/badge/models-run%20locally-4a6a8f?style=flat-square&logo=ollama&logoColor=white">
<img alt="UI: React 19 and Vite" src="https://img.shields.io/badge/UI-React%2019%20%2B%20Vite-4a6a8f?style=flat-square&logo=react&logoColor=white">
<img alt="Runs in Docker" src="https://img.shields.io/badge/Docker-ready-4a6a8f?style=flat-square&logo=docker&logoColor=white">
</p>

<p>
<a href="#quick-start">Quick start</a> ·
<a href="#what-it-does">Features</a> ·
<a href="#connect-an-agent">MCP</a> ·
<a href="#documentation">Docs</a> ·
<a href="CONTRIBUTING.md">Contributing</a>
</p>

<sub><i>Charles is a working name.</i></sub>

</div>

<br>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/ask-dark.png">
  <img src="docs/assets/screenshots/ask-light.png" alt="Ask and search: a question answered with four cited passages from a commit, a wiki page and a meeting">
</picture>

## Why Charles

The answer to "why does the code do this?" is rarely in the code. It sits in a design page, a ticket, a
review thread or a meeting that an agent never sees. Charles ingests all of it into one time-aware
knowledge graph in its own Neo4j, with vectors and full-text, and serves it to agents per project. Every
answer is a ranked list of passages with where each came from and why it ranks, so the agent, not a
model, decides what holds. Paired with a code graph such as [Cerebro](https://github.com/shubhamcodess/cerebro),
an agent can go from a method to the pull request, ticket, page and decision behind it.

## What it does

- **Reads every source a project has.** Confluence, Jira, Git and GitHub pull requests with their reviews, local folders, documents, diagrams, images, recordings and videos.
- **Answers with evidence.** Hybrid recall (full-text, vectors and the graph), a reranker and freshness priors produce ranked passages with citations, never generated summaries.
- **Knows time.** Every version is kept with when it held. The decision timeline shows what was written, in order, and any question can be asked as of a past date.
- **Checks pages against the code.** Claims in documents are compared with the latest code scan, and out-of-date passages are flagged with the evidence.
- **Reads pictures and meetings.** Diagrams are parsed, images described by a local vision model, and speech transcribed, with answers cited to the moment in the recording.
- **Runs locally.** Models run on your machine (embeddings, reranker, an NLI checker, Whisper, Docling, a small vision model through Ollama). Nothing calls a hosted API.
- **Grows with a team.** A central mode applies source permissions per API key, and a finished ingestion can be shared as a snapshot.

## See it

<table>
  <tr>
    <td width="50%"><b>Overview</b><br><sub>Sources, items, decisions and open questions</sub><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/overview-dark.png"><img src="docs/assets/screenshots/overview-light.png" alt="Project overview"></picture></td>
    <td width="50%"><b>Decisions</b><br><sub>Every version of a decision, dated and in order</sub><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/decisions-dark.png"><img src="docs/assets/screenshots/decisions-light.png" alt="Decisions timeline"></picture></td>
  </tr>
  <tr>
    <td><b>Code view</b><br><sub>What the project knows about one class, with its history</sub><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/code-dark.png"><img src="docs/assets/screenshots/code-light.png" alt="Code view of a class"></picture></td>
    <td><b>Verification</b><br><sub>Pages whose claims no longer match the code</sub><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/verification-dark.png"><img src="docs/assets/screenshots/verification-light.png" alt="Verification list"></picture></td>
  </tr>
  <tr>
    <td><b>Sources</b><br><sub>Where knowledge comes from, synced on a schedule</sub><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/sources-dark.png"><img src="docs/assets/screenshots/sources-light.png" alt="Sources list"></picture></td>
    <td><b>Agent setup</b><br><sub>Ready-to-copy MCP config, with the code graph alongside</sub><br>
      <picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/agent-dark.png"><img src="docs/assets/screenshots/agent-light.png" alt="Agent setup page"></picture></td>
  </tr>
</table>

<sub>The screenshots show the built-in sample data (<code>pnpm --filter @kg/web demo</code>).</sub>

## Quick start

You need Node 22.12 or later with pnpm, and Docker for Neo4j. Models run natively on the Mac; see
[Operating Charles](docs/operations.md#running-models-on-a-mac).

```bash
pnpm install && pnpm build
cp .env.example .env              # set KG_NEO4J_PASSWORD; kg and docker compose both read it
docker compose up -d neo4j        # own Neo4j on bolt://localhost:7688, data in ~/.knowledge-layer/neo4j
pnpm cli init                     # data folder and master key
pnpm cli serve                    # http://127.0.0.1:8790/ (start the worker and Ollama first)
```

To look around without data or models, run the sample: `pnpm --filter @kg/web demo`.
The full guide, from a fresh Mac to your first Jira, Confluence and Git sources, is
**[Local setup](docs/local-setup.md)**. To run the published image instead, see **[Docker](docs/docker.md)**.

## Connect an agent

Create a key for the project, then open **Agent setup**: it fills in the config for Claude Code and other
clients, adds the paired code graph, and checks the connection. For Claude Code:

```bash
claude mcp add --transport http knowledge http://127.0.0.1:8790/mcp --header "Authorization: Bearer $KG_API_KEY"
```

Give the agent the combined skill in [`skills/code-and-knowledge/SKILL.md`](skills/code-and-knowledge/SKILL.md),
which says which server to ask for what and which to trust when they disagree.

<details>
<summary><b>The 13 MCP tools</b></summary>
<br>

| Area | Tools |
|---|---|
| Orient | `knowledge_overview`, `ingest_status` |
| Ask | `ask_context`, `search_knowledge`, `context_for_code`, `read_artifact` |
| Time | `decisions`, `history`, `changes` |
| Rules | `conventions`, `verify` |
| Write back | `record`, `feedback` |

</details>

## How it works

```mermaid
flowchart LR
  S["Sources<br/>wiki · tickets · PRs · git · files · media"] --> P["Pipeline<br/>segment · link · embed"]
  P --> G[("Neo4j<br/>graph · vectors · full-text")]
  W["Local models<br/>embed · rerank · NLI · Whisper · vision"] --- P
  G --> R["Ranking<br/>hybrid recall · rerank · freshness"]
  C["Code graph<br/>over MCP"] --- R
  R --> M["MCP tools"]
  R --> U["Web UI"]
  R --> A["REST API"]
```

Each source is read on its schedule, split into passages, linked to people, tickets and code, and embedded
by the local models. After the first ingestion, only differences are read. A question runs full-text,
vector and graph recall together, reranks the candidates, and returns passages with citations and the
reasons they rank. The plan of record, with every decision, is [NORTHSTAR.md](NORTHSTAR.md).

## Documentation

| Read | For |
|---|---|
| [Local setup](docs/local-setup.md) | A fresh Mac to a running server: sources, backups, the master key, updates, troubleshooting |
| [Docker](docs/docker.md) | Running the published image with Compose, and publishing a new one |
| [Operating Charles](docs/operations.md) | Models on a Mac, sharing with a team, the admin API, the web app |
| [Testing](docs/testing.md) | The test suite, Neo4j contract tests, the Python worker and the UI |
| [Evals](docs/evals.md) | The evaluation harness and the measured results with real models |
| [Design system](design/DESIGN.md) | Tokens and rules for the UI, shared with the code graph |
| [NORTHSTAR.md](NORTHSTAR.md) | The plan of record: status, decisions, measurements, open questions |
| [CLAUDE.md](CLAUDE.md) | The rules and layout for anyone, person or agent, changing the code |

## Contributing

Issues and pull requests are welcome. Start with [CONTRIBUTING.md](CONTRIBUTING.md) and follow the
[Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## License

Charles is licensed under the [Apache License 2.0](LICENSE). Copyright 2026 Shubham Prakash.
