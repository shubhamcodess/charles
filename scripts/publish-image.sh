#!/usr/bin/env bash
# Build the server image for Apple silicon and Intel and push it to GitHub's container registry.
#
#   scripts/publish-image.sh           build both CPUs and push  ghcr.io/shubhamcodess/charles:{VERSION, sha-COMMIT, latest}
#   scripts/publish-image.sh --local   build for this machine only and load it into Docker (no push), to try it first
#
# Once, before the first push (the token needs the write:packages scope):
#   gh auth refresh -h github.com -s write:packages
#   gh auth token | docker login ghcr.io -u shubhamcodess --password-stdin
# No GitHub Actions minutes are used: everything runs on this machine. Guide: docs/docker.md.
set -euo pipefail
cd "$(dirname "$0")/.."

# Image name; KG_IMAGE overrides it. deploy/docker-compose.yml uses the same default.
IMAGE=${KG_IMAGE:-ghcr.io/shubhamcodess/charles}
VERSION=$(node -p 'require("./package.json").version')
SHA=$(git rev-parse --short HEAD)
LABELS=(--label "org.opencontainers.image.source=https://github.com/shubhamcodess/charles"
        --label "org.opencontainers.image.revision=$(git rev-parse HEAD)"
        --label "org.opencontainers.image.version=$VERSION")

if [[ -n "$(git status --porcelain)" ]]; then
  echo "The working tree has uncommitted changes; commit or stash them so the image matches commit $SHA." >&2
  exit 1
fi

if [[ "${1:-}" == "--local" ]]; then
  docker build -f docker/server/Dockerfile "${LABELS[@]}" -t "$IMAGE:$VERSION" -t "$IMAGE:latest" .
  echo "Built $IMAGE:$VERSION for this machine. Try it: (cd deploy && KG_VERSION=$VERSION docker compose up -d)"
  exit 0
fi

# A builder that can make images for several CPUs (Docker Desktop's default one may not).
docker buildx inspect kg-multiarch >/dev/null 2>&1 || docker buildx create --name kg-multiarch --driver docker-container >/dev/null
docker buildx build --builder kg-multiarch --platform linux/arm64,linux/amd64 \
  -f docker/server/Dockerfile "${LABELS[@]}" \
  -t "$IMAGE:$VERSION" -t "$IMAGE:sha-$SHA" -t "$IMAGE:latest" --push .
echo "Pushed $IMAGE:$VERSION, $IMAGE:sha-$SHA and $IMAGE:latest."
