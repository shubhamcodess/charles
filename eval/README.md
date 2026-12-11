# Evaluation harness

Runs golden questions against a corpus through the real pipeline and compares the full ranker with
single-channel baselines and ablations.

```bash
KG_INFERENCE_MODE=fake pnpm eval                          # synthetic estate, fake models, in-memory store
pnpm eval eval/corpora/synthetic --out eval/results/mac.json   # real models through the perception worker
pnpm eval --store neo4j                                   # same, against the Neo4j in docker compose
```

Systems: `full` (hybrid recall, graph, rerank, priors), `bm25-only`, `vector-only`, `no-graph`,
`no-rerank`. Metrics: nDCG@10, recall@20, MRR, freshness violations (a known-stale document ranked
above every current answer), latency, and for `ask_context` the share of questions answered, the
share whose pack holds a document judged 2, and tokens used.

A corpus is a folder with `estate.json` (sources, tickets, code symbols, documents) and
`golden.json` (questions with graded judgments, stale documents and optional code anchors). Fake
models are lexical, so their numbers only show that the plumbing works; quality numbers come from a
run with real models.

## Kafka public corpus

```bash
KG_GITHUB_TOKEN=... pnpm import:kafka --since 2024-01-01            # clones apache/kafka into the data dir
pnpm import:kafka --repo ~/src/kafka --skip pulls --issues 1000      # from a local clone, no pull requests
```

Reads the repository (commits since `--since`, documentation files, classes from the source), the KIP
pages in the KAFKA Confluence space, the KAFKA Jira project and the pull requests through the
product's own connectors, and writes `eval/corpora/kafka/estate.json` and `import.json` (kept out of
git). Questions go in `eval/corpora/kafka/golden.json`, which an import never overwrites; name
documents by their ids: `KIP-500`, `KAFKA-12345`, `PR-12345`, `commit:<sha12>`, `file:<path>`.
`--kips`, `--issues`, `--pulls` and `--commits` cap each source; `--methods` adds methods to the
classes. A source that cannot be reached is reported and the others are still written.
