# Testing

Everything runs on your machine; there are no CI workflows. Unit tests use the in-memory store and fake
models, so they need no database, no models and no network.

## The test suite

```bash
pnpm test                    # every package (Vitest)
pnpm build                   # tsc -b over every package (also the typecheck) and the web app
pnpm lint                    # ESLint
```

On `main` (2026-12-23): 336 tests in 32 files. Without a Neo4j, 313 pass and the 23 Neo4j contract tests
are skipped. Run those too against a local Neo4j:

```bash
docker compose up -d neo4j
KG_TEST_NEO4J_URI=bolt://localhost:7688 KG_TEST_NEO4J_PASSWORD=<your password> pnpm test
```

What is covered, by package: `store` (the `KnowledgeStore` contract that both adapters must pass),
`connectors` (Confluence, Jira, Git, GitHub, folders and diagrams, against recorded fixtures and local fakes),
`pipeline` (ingestion, incremental sync, media), `ranking`, `ledger` (decisions, verification and stale
facts), `linking`, `snapshot` (round trip, and a check that exports carry no credentials), `http-api`,
`mcp-server`, `admin`, `cli`, `config`, `inference` and `web`.

## Rules the tests hold

- Store behaviour goes in `packages/store/test/contract.ts`, so the in-memory and Neo4j adapters stay in step.
- Connectors are tested against recorded fixtures or local fakes, never live company systems.
- A new verification rule needs a true and a stale example in `packages/ledger/test/verify.test.ts`, and must not
  raise false alarms in the drift report.
- Snapshots never carry credentials, keys or query logs; `packages/snapshot/test` checks the export for them.
- The fake models are deterministic but not good models: never tune ranking against them. Quality numbers come
  from the evaluation harness with real models ([evals.md](evals.md)).

## The Python worker

```bash
cd workers/perception
python3 -m venv .venv && .venv/bin/pip install -e '.[models,test]'
cd ../.. && pnpm test:worker          # fake backend, no models needed
```

## The web app

`pnpm build` type-checks and builds `packages/web`; `packages/web/test` covers the app's own logic.
To look at the UI without data or models, run the sample: `pnpm --filter @kg/web demo`
(http://127.0.0.1:8790/). Check UI changes in light and dark themes and at phone, tablet and desktop widths.

## Before a pull request

1. `pnpm test`, `pnpm build` and `pnpm lint` pass.
2. If you touched ranking, the ledger or verification, run `pnpm eval` before and after and put both in the
   pull request ([evals.md](evals.md)).
3. Commit messages end with `[skip ci]`.
