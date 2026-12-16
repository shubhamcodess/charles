# Run Charles on your Mac

Step by step, from a fresh Mac to a running server with your first sources, and how to keep your data
safe however much you change the code. Written for one person on a MacBook (Apple silicon).

Everything you ingest lives in **one data folder outside the repository**, `~/.knowledge-layer`. The
repository only holds code. You can pull, switch branches, `git clean -fdx`, delete the clone or clone
again, and the data stays where it is.

| Part | Where it runs | Port |
|---|---|---|
| Neo4j (the knowledge graph) | Docker, container `kg-neo4j` | Bolt `7688`, Browser `7475` |
| Server: REST API, MCP endpoint, job runner, web app | natively, `kg serve` | `8790` |
| Perception worker: embeddings, reranker, NLI, Whisper, Docling, OCR | natively, Python | `8765` |
| Ollama: the vision model for pictures and slides | natively | `11434` |

Models run natively because Docker on macOS has no Metal GPU. Every port listens on this machine only.

## 1. Prerequisites

| Need | Check | Install |
|---|---|---|
| Node 22.12 or newer | `node -v` | `brew install node@22` |
| pnpm 10 | `pnpm -v` | `corepack enable` (then `pnpm -v` installs it) |
| Docker Desktop, running | `docker compose version` | [docker.com](https://www.docker.com/products/docker-desktop/) |
| Python 3.11 or newer (3.12 tested) | `python3 --version` | `brew install python@3.12` |
| Ollama | `ollama --version` | `brew install ollama`, then `brew services start ollama` |
| ffmpeg (recordings and videos) | `ffmpeg -version` | `brew install ffmpeg` |
| Git | `git --version` | comes with the Xcode command line tools |

Neo4j asks Docker for about 7 GB (4 GB heap, 3 GB page cache). In Docker Desktop, **Settings →
Resources**, give Docker at least 10 GB of memory, or 12 GB when the code graph's Neo4j runs too.

## 2. Get the code

```bash
mkdir -p ~/code && cd ~/code
git clone https://github.com/shubhamcodess/charles.git
cd charles
pnpm install
pnpm build              # the server and the web app
```

A short name for the command line saves typing. Add it to `~/.zshrc` (change the path if your clone
lives elsewhere):

```bash
echo "alias kg='pnpm --dir $HOME/code/charles --silent cli --'" >> ~/.zshrc && source ~/.zshrc
kg help
```

`kg` then works from any folder. It runs inside the checkout, so give it **full paths** for files and
folders (`kg snapshot import /Users/you/Backups/...`, not `./...`).

## 3. Settings

```bash
cp .env.example .env
```

Open `.env` and set **`KG_NEO4J_PASSWORD`** to a password of your own (any long string). Leave
`KG_DATA_DIR` and `KG_MASTER_KEY` commented out or empty: the defaults are what this guide assumes.

`kg` and `docker compose` both read this `.env`. A variable set in your shell wins over the file.
`.env` is ignored by git, so `git pull` never touches it, but `git clean -fdx` and a fresh clone do
not keep it: step 9 keeps a copy with your backups.

| Variable | Default | What it does |
|---|---|---|
| `KG_DATA_DIR` | `~/.knowledge-layer` | The data folder: graph, file copies, git mirrors, snapshots, logs, `master.key`. Keep the default. If you change it, use a full path outside any git checkout (no `~` in `.env`), and also `export` it in the shell that starts the worker, which reads only the shell |
| `KG_NEO4J_PASSWORD` | `change-me-please` | Neo4j's password. Neo4j takes it **only the first time it starts** with an empty folder; changing it later needs the steps under Troubleshooting |
| `KG_MASTER_KEY` | empty | Encrypts stored tokens. Empty means `kg init` makes one and keeps it in `~/.knowledge-layer/master.key`. See step 10 |
| `KG_ADMIN_TOKEN` | not set | When set, the web app and admin API ask for it. Leave unset on your own Mac: requests from this machine act as the operator |
| `KG_HTTP_PORT` | `8790` | Server and web app port |
| `KG_INFERENCE_MODE` | `real` | `real` talks to the worker and Ollama. Keep `real` with your data folder (see Troubleshooting) |
| `KG_VISION_MODEL` | `gemma4:e4b` | Ollama model for pictures and slides |
| `KG_MEDIA` | `on` | `off` skips images, recordings and videos |
| `KG_TRANSCRIBE_LANGUAGE` | detect | Set `en` or `hi` to fix the meeting language |
| `KG_NEO4J_HEAP`, `KG_NEO4J_PAGECACHE` | `4G`, `3G` | Neo4j memory |

## 4. Start Neo4j and create the data folder

```bash
docker compose up -d neo4j
docker compose ps                  # kg-neo4j should show "Up"; give it about 20 seconds to start
kg init
```

`kg init` prints the data folder (`/Users/you/.knowledge-layer`), writes `master.key` there with
permissions `600`, and creates the graph schema. If it prints a warning that the data folder is inside a
git checkout, stop and fix `KG_DATA_DIR` first.

Neo4j Browser, to look at the graph with Cypher: http://localhost:7475 (user `neo4j`, your
`KG_NEO4J_PASSWORD`, connect to `bolt://localhost:7688`).

### Already ran it before this guide?

Older setups kept Neo4j's files in the repository's `data/` folder. Move them out once:

```bash
cd ~/code/charles
ls data 2>/dev/null; grep KG_DATA_DIR .env; ls ~/.knowledge-layer 2>/dev/null
```

If `data/neo4j` exists:

```bash
docker compose stop neo4j                  # stop kg serve too (Ctrl+C)
mkdir -p ~/.knowledge-layer
ls ~/.knowledge-layer/neo4j 2>/dev/null    # must print nothing; if it lists files, stop and ask
mv data/neo4j ~/.knowledge-layer/neo4j
```

Then delete the `KG_DATA_DIR=./data` line from `.env` if it has one, and run `docker compose up -d neo4j`
(it recreates the container with the new folder). Anything else in `data/` (`blobs`, `mirrors`,
`master.key`) moves the same way, one item at a time, only where `~/.knowledge-layer` has no item of that
name yet. If both places have a `master.key`, keep both and compare them (`diff`) before you go on.

## 5. Models and the worker

```bash
ollama pull gemma4:e4b

cd ~/code/charles/workers/perception
python3 -m venv .venv
.venv/bin/pip install -e '.[models,apple]'       # add ,diarize for speaker labels
.venv/bin/kg-worker --mode real                  # leave this running in its own terminal tab
```

The first request downloads each model from Hugging Face into `~/.cache/huggingface`, and Ollama
keeps its models in `~/.ollama`; both are outside the repository and outside the data folder, so a
reset never downloads them again. The worker only opens files under the data folder. A **Folder**
source elsewhere needs that folder listed too:

```bash
KG_WORKER_ALLOWED_ROOTS="$HOME/.knowledge-layer:/Users/you/docs" .venv/bin/kg-worker --mode real
```

Check it: `curl -s http://127.0.0.1:8765/health`. Worker details: [`workers/perception/README.md`](../workers/perception/README.md).

## 6. Start the server

```bash
kg serve
```

It prints the data folder, `Web UI: http://127.0.0.1:8790/` and the API docs address. Open the web app;
on your own Mac it opens without signing in. Stop with Ctrl+C. Neo4j keeps running in Docker
(`docker compose stop neo4j` stops it).

Every day after that: Docker Desktop running, the worker in one tab, `kg serve` in another. Ollama
runs as a background service.

## 7. Your first project and sources (in the web app)

1. **Organizations** → create one. Open it, **Projects** → create a project (one system or product).
2. **Sources** → **Add source**, pick a kind, fill the fields, pick how often it syncs. The first sync
   starts at once; follow it on **Jobs**.

**Jira** (route **REST token**)

| Where Atlassian runs | Site address | Token |
|---|---|---|
| Cloud | `https://<site>.atlassian.net` | **Account email** + an **API token** from id.atlassian.com → Security → API tokens |
| Data Center | your server, e.g. `https://jira.company.com` | a **Personal access token** from your Jira profile → Personal access tokens |

**JQL** picks the issues, e.g. `project = PAY`. Add custom fields under **Extra fields** if you need them.

**Confluence** (route **REST token**): the same tokens. Site address is `https://<site>.atlassian.net/wiki`
on Cloud, or your server's address on Data Center. Give a **Space key** (`ENG`), a **Page id** (that page
and everything under it) or a **Label**.

Data Center with no API access? Export from Atlassian and use the **Export upload** route instead.

**Git**: **Remote URL** with the repository's HTTPS address (add a read-only token for a private
repository), or **Clone on this machine** with the path of a clone you already have. **GitHub** adds pull
requests and review threads: owner, repository names, and a fine-grained read-only token.

Tokens are encrypted with the master key before they are stored and are never shown again
(**Credentials** lists them). The same from the command line:

```bash
kg org create Acme                                  # prints the organization id
kg project create --org <orgId> Payments            # prints the project id
JIRA_TOKEN='you@acme.com:<api token>' kg source add <projectId> --kind jira --name "Jira PAY" \
  --root baseUrl=https://acme.atlassian.net --root 'jql=project = PAY' --schedule hourly --secret-env JIRA_TOKEN
kg source add <projectId> --kind git --name shop-api --root url=https://github.com/acme/shop-api.git --secret-stdin   # private repo: paste a read-only token
kg sync <sourceId>
```

(Data Center: `--secret-kind atlassian-pat` and the bare token.)

### Connect an agent over MCP

**API keys** → create a key for the project (shown once). **Agent setup** shows the MCP endpoint,
`http://127.0.0.1:8790/mcp` with `Authorization: Bearer <key>`, ready-made config for common agents, and
the combined skill (`skills/code-and-knowledge/SKILL.md`). `kg mcp-config <projectId>` prints the same.

## 8. Running beside Cerebro

The two products share nothing and run side by side:

| | Charles | Cerebro |
|---|---|---|
| Neo4j container | `kg-neo4j` | `cerebro-neo4j` |
| Bolt / Browser | `7688` / `7475` | `7687` / `7474` |
| App and web | `8790` | `9090` |
| Data | `~/.knowledge-layer` | Docker volumes and `~/.cerebro` |
| Master key | `~/.knowledge-layer/master.key` | `CEREBRO_MASTER_KEY` |

To let Charles check its documents against the code (verification, code references), pair the project
with a Cerebro project: in Cerebro create an API key for its project, then in Charles open **Code graph**,
give `http://localhost:9090/mcp` and that key, press **Pair**, then **Test connection**. Agents get both MCP servers from
**Agent setup**. Give Docker memory for both databases (step 1).

## 9. Backups

**Full backup** (everything, best before a risky change or a Neo4j upgrade). Neo4j must be stopped
while you copy, so the files are consistent:

```bash
mkdir -p ~/Backups
# stop kg serve (Ctrl+C) first
cd ~/code/charles && docker compose stop neo4j
cp .env ~/.knowledge-layer/env.backup             # your settings travel with the data
tar -czf ~/Backups/knowledge-layer-$(date +%F).tgz -C ~ .knowledge-layer
docker compose start neo4j
```

The archive holds `master.key` and your encrypted tokens, so keep it as private as your laptop.

**Restore a full backup:**

```bash
# stop kg serve
cd ~/code/charles && docker compose stop neo4j
mv ~/.knowledge-layer ~/.knowledge-layer.before-restore     # keep it until the restore works
tar -xzf ~/Backups/knowledge-layer-2026-12-16.tgz -C ~
docker compose start neo4j && kg serve
```

**One project as a snapshot** (smaller, portable, can go to a teammate):

```bash
kg snapshot export <projectId>                     # into ~/.knowledge-layer/snapshots/...
kg snapshot import /full/path/to/snapshot --replace
```

A snapshot carries the project's knowledge, never tokens or API keys: after an import, add the source
tokens again (**Sources** → a source's **…** menu → **Replace token**) and make new API keys. **Snapshots** in the web
app does the same. Snapshots live inside the data folder, so copy any you want to keep elsewhere.

Time Machine includes `~/.knowledge-layer`, but it copies Neo4j while it runs; treat the tar backup as
the one you trust.

## 10. Keep the master key safe

`~/.knowledge-layer/master.key` decrypts every stored token. Without it the data still works, but each
source's token has to be entered again. Make one extra copy now, somewhere that is not this laptop
(a password manager note):

```bash
cat ~/.knowledge-layer/master.key
```

Never change or delete it. If you'd rather keep it out of the data folder, put it in `KG_MASTER_KEY`
(in `.env` or `~/.zshrc`) and delete the file only after `kg serve` works with the variable.

## 11. Updating after a git pull

```bash
cd ~/code/charles
git pull
pnpm install
pnpm build                                          # or you keep running the old web app
cd workers/perception && .venv/bin/pip install -e '.[models,apple]' && cd ../..   # when workers/ changed
kg serve                                            # restart the worker too if it changed
```

The graph schema and indexes are updated when the server starts. If `docker-compose.yml` names a new
Neo4j image, take a full backup first (Neo4j upgrades its files and can't go back), then
`docker compose pull neo4j && docker compose up -d neo4j`.

What can and cannot touch your data:

| Safe for your data | Changes or loses it |
|---|---|
| `git pull`, branches, `git stash`, `git reset --hard` | `rm -rf ~/.knowledge-layer` |
| `git clean -fdx` (then `pnpm install`, `pnpm build`, the worker's venv, and `.env` from `env.backup`) | Pointing `KG_DATA_DIR` elsewhere (the old folder stays, you just see an empty one) |
| Deleting the clone or cloning again | Losing `master.key` (tokens must be entered again) |
| `docker compose down`, `down -v`, removing the container or image | A new Neo4j image without a backup |
| A new `.env` with the same `KG_NEO4J_PASSWORD` | Changing `KG_EMBED_MODEL` or `KG_EMBED_DIMENSIONS` (stored vectors no longer match; export a snapshot first and import it back, which embeds again) |

## 12. Starting clean

To start from an empty knowledge graph and keep the old one, move it aside, don't delete it:

```bash
# stop kg serve
cd ~/code/charles && docker compose down
mv ~/.knowledge-layer ~/.knowledge-layer.old-$(date +%F)
docker compose up -d neo4j && kg init && kg serve
```

`kg init` makes a new master key; the old one stays in the moved folder. Delete the old folder yourself
once you're sure you don't need it.

## 13. Look around without data or models

```bash
pnpm --filter @kg/web demo       # http://127.0.0.1:8790/ with sample organizations, sources and jobs
```

The demo keeps its data in memory and a temporary folder, and touches neither Neo4j nor your data folder. It uses port 8790,
so stop it before `kg serve`.

## 14. Troubleshooting

- **`Data folder ... is inside the git checkout`**: `KG_DATA_DIR` points into a clone. Remove it from
  `.env` (and your shell) and move the folder as in step 4.
- **"Connection was closed by server" right after starting Neo4j**: it is still starting; wait 20
  seconds and run the command again.
- **Neo4j "connection refused" or "ServiceUnavailable"**: start Docker Desktop, then
  `docker compose up -d neo4j`; `docker compose logs neo4j` says why it stopped.
- **Neo4j "authentication failure"**: `KG_NEO4J_PASSWORD` differs from the one Neo4j was created with.
  Put the old one back in `.env`. To change it for real, sign in to Neo4j Browser with the old one and run
  `ALTER CURRENT USER SET PASSWORD FROM 'old' TO 'new'` in the `system` database, then change `.env`.
- **Neo4j exits with an out-of-memory error**: give Docker more memory (step 1) or lower
  `KG_NEO4J_HEAP` and `KG_NEO4J_PAGECACHE`.
- **Port 8790 in use**: the demo or another `kg serve` is running. `lsof -i :8790` shows which.
- **Jobs fail with "fetch failed" on 8765 or 11434**: the worker or Ollama isn't running (step 5).
- **The worker answers 403**: the file is outside its allowed folders; set `KG_WORKER_ALLOWED_ROOTS` (step 5).
- **Stored tokens can't be read after a change**: the master key changed. Put the old `master.key`
  back from your copy (step 10).
- **"Atlassian Cloud needs the credential as email:api-token"**: choose **Cloud** and fill both the email
  and the API token, or **Data Center** for a personal access token.
- **Old web app after a pull**: run `pnpm build`, then restart `kg serve`.
- **Want to click around without models?** Use the demo (step 13). Don't point `KG_INFERENCE_MODE=fake`
  at your real data: its stand-in vectors would mix with the real ones in your graph.
