# Run Charles from the published image

The server (REST API, MCP endpoint, job runner and web app) runs as a Docker image from GitHub's container
registry, next to its Neo4j. No checkout, Node or pnpm needed. The models still run natively on the Mac,
because Docker on macOS has no Metal GPU: the perception worker and Ollama, exactly as in
[local-setup.md](local-setup.md) §5.

| Part | Where it runs | Port (this machine only) |
|---|---|---|
| Neo4j | Docker, container `kg-neo4j` | Bolt `7688`, Browser `7475` |
| Server and web app | Docker, container `kg-server`, image `ghcr.io/shubhamcodess/charles` (`KG_IMAGE` to use another name) | `8790` |
| Perception worker | natively, Python | `8765` |
| Ollama | natively | `11434` |

## 1. Log in to the registry (once)

The repository is private, so its images are too. Docker needs a GitHub token that can read packages:

```bash
gh auth refresh -h github.com -s read:packages      # add write:packages too if you will publish
gh auth token | docker login ghcr.io -u shubhamcodess --password-stdin
```

## 2. Get the Compose file

Download [`deploy/docker-compose.yml`](../deploy/docker-compose.yml) into a folder of its own, for example
`~/apps/knowledge-layer`, or use it from a checkout as it is.

```bash
mkdir -p ~/apps/knowledge-layer && cd ~/apps/knowledge-layer
gh api repos/shubhamcodess/charles/contents/deploy/docker-compose.yml -H "Accept: application/vnd.github.raw" > docker-compose.yml
```

Settings come from your shell or a `.env` file next to it. The names are the checkout's, so copying your
checkout's `.env` there works. The only one you must set:

```bash
echo "KG_NEO4J_PASSWORD=<your Neo4j password>" > .env
```

`KG_DATA_DIR` defaults to `~/.knowledge-layer`, the same folder the source setup uses. It is mounted into the
server at the **same path**, because the server hands file paths to the native worker and both must name the
same file.

## 3. Start

Start the worker and Ollama first (local-setup.md §5), then:

```bash
docker compose up -d
docker compose logs -f server       # "Listening on ..." then "Web UI: http://localhost:8790/"
```

Open http://localhost:8790. The first start runs `kg init` (data folder, `master.key`, graph schema); every
start repeats it safely. With no `KG_ADMIN_TOKEN`, requests from this Mac act as the operator, as in the source
setup.

The command line runs inside the container:

```bash
docker compose exec server kg help
docker compose exec server kg sync <sourceId>
```

Give it paths as the container sees them: the data folder is at the same path as on the Mac, nothing else of
the Mac is visible. A **Folder** or **Clone on this machine** source therefore needs its folder mounted too: add
a line like `- /Users/you/docs:/Users/you/docs:ro` under the server's `volumes:` and list it in the worker's
`KG_WORKER_ALLOWED_ROOTS`.

## 4. Switching from the source setup

The container names, ports and data folder are the ones the checkout's `docker-compose.yml` uses, so the image
opens the same graph and keys:

```bash
cd ~/code/charles && docker compose down       # the checkout's Neo4j; stop kg serve too (Ctrl+C)
cd ~/apps/knowledge-layer && docker compose up -d
```

Back to the source setup: `docker compose down` here, then `docker compose up -d neo4j` and `kg serve` in the
checkout. Take a backup first either way (local-setup.md §9).

## 5. Beside Cerebro

Pair a project with the code graph as in local-setup.md §8, with one difference: from inside the container,
"localhost" is the container itself, so give Cerebro's address as **`http://host.docker.internal:9090/mcp`**.
Agents on the Mac keep using `http://localhost:9090/mcp` and `http://localhost:8790/mcp`.

## 6. Updating

```bash
docker compose pull && docker compose up -d
```

`KG_VERSION=0.1.0` in `.env` pins a version instead of `latest`. Each image is also tagged `sha-<commit>`.

## 7. Publishing a new image

From a clean checkout of `main`, on the Mac (no GitHub Actions minutes used):

```bash
gh auth refresh -h github.com -s write:packages
gh auth token | docker login ghcr.io -u shubhamcodess --password-stdin
scripts/publish-image.sh --local    # optional: build for this Mac only and try it with deploy/docker-compose.yml
scripts/publish-image.sh            # build for Apple silicon and Intel, push version, sha-<commit> and latest
```

## How the container stays on this machine (D-122)

A local server refuses to listen on anything but a loopback address. Inside a container it has to listen on
every interface for Docker to forward the port, so the image sets `KG_HTTP_HOST=0.0.0.0` with
`KG_HTTP_PUBLISHED_ON_LOOPBACK=true`, and the Compose file publishes the port as `127.0.0.1:8790:8790`. That
setting is a promise about the Compose file: if you change the port line to `8790:8790` (every interface), also
set `KG_MODE=central` and an admin token, exactly as for any shared server.
