# Evals

Retrieval quality is measured by an evaluation harness ([`eval/`](../eval)) that runs golden questions through
the real pipeline and compares the full ranker with single-channel baselines and ablations.

```bash
KG_INFERENCE_MODE=fake pnpm eval                 # plumbing check: fake models, in-memory store, seconds
KG_INFERENCE_MODE=real pnpm eval --store neo4j   # quality: real models through the perception worker
pnpm bench                                        # throughput and latency on this machine
```

## What is measured

| Part | Question it answers | Metrics |
|---|---|---|
| Retrieval | Does the right evidence come first? 24 golden questions over a synthetic estate | nDCG@10, recall@20, MRR, stale wins (a known-stale page ranked above every current answer), latency |
| Baselines and ablations | Does each part earn its place? | `full` against `bm25-only`, `vector-only`, `no-graph`, `no-rerank` |
| `ask_context` | Is the answer pack useful and small? | share answered, share whose pack holds a document judged 2, tokens |
| Decision timelines | 40 chains (30 template, 10 free prose) | every version kept, in decision order, correct as of a past date, current evidence first |
| Stale facts | 40 planted out-of-date claims, 60 true ones | found, false alarms, by check type |
| Media | 12 diagrams, 12 pictures, 12 spoken meetings | nDCG@10 and recall@5 per group, gap to text, timed citations |
| Snapshots | Does an exported and re-imported project rank the same? | nDCG@10 before and after |

Fake models are lexical, so their numbers show only that the parts work together. Real numbers come from a
run with real models.

## Results with real models

MacBook Pro M4 Pro, 48 GB, 2026-12-11 (NORTHSTAR §6 has the model versions and the full tables).

| System | nDCG@10 | R@20 | MRR | Stale wins |
|---|---|---|---|---|
| **full** | **0.886** | **1.000** | **0.837** | **1** |
| bm25-only | 0.699 | 0.750 | 0.688 | 3 |
| vector-only | 0.767 | 0.990 | 0.675 | 4 |
| no-graph | 0.891 | 0.986 | 0.852 | 0 |
| no-rerank | 0.845 | 1.000 | 0.737 | 1 |

- `ask_context`: 100 % answered, the answer in the pack 88 %, 193 tokens on average, p95 1.7 s (target under 3 s).
- Stale facts: 40/40 found, 0/60 false alarms, every check type 5/5. A stale page above the current one in
  `ask_context`: 0/40 with the code check.
- Decision timelines: every version kept and in order (100 %), correct as of a past date (100 %), versions
  flagged as decision wording 94 %, plain pages flagged 0, current evidence first 73 %.
- Media: diagrams and pictures match text (nDCG@10 1.000); meetings 0.631 with recall@5 1.000, every answer
  found at the right moment with a timed citation (12/12).
- Snapshot round trip: nDCG@10 0.886 → 0.886.

## Plumbing check with fake models

Reproduced on 2026-12-23 on `main` (in-memory store): `full` nDCG@10 0.860, R@20 1.000, MRR 0.796 against
`bm25-only` 0.688 and `vector-only` 0.740; stale facts 35/40 with 0/60 false alarms; snapshot round trip
0.860 → 0.860. These match the plumbing tables in NORTHSTAR §6.

## Open

- A public corpus built from Apache Kafka's code, KIPs, Jira and pull requests (`pnpm import:kafka`, D-085) is
  built; the full import and hand-written questions are pending.
- Meetings rank second behind the design page they discuss; how much a recording should count is an open
  question (NORTHSTAR §7).
- Central mode with real Atlassian permissions and learned ranking from real feedback still need a run on real
  systems.
