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
