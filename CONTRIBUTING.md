# Contributing to Charles

Thanks for helping. Bug reports, connectors and packs for new source systems, fixes and docs are all welcome.
By taking part you agree to the [Code of Conduct](CODE_OF_CONDUCT.md).

## Before you start

- Read [NORTHSTAR.md](NORTHSTAR.md), the plan of record: status, decisions and what's next. [CLAUDE.md](CLAUDE.md)
  has the rules and the layout, for people and agents alike.
- For anything bigger than a small fix, open an issue first so we can agree on the approach.
- Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## Set up

```bash
pnpm install
pnpm test          # unit tests: in-memory store and fake models, no Docker needed
pnpm build         # typecheck and build every package and the web app
pnpm lint
```

More in [docs/local-setup.md](docs/local-setup.md) and [docs/testing.md](docs/testing.md).

## Rules

These are the non-negotiable rules from CLAUDE.md, in short. A pull request that breaks one will be asked to change.

1. **No product name in code.** Packages are `@kg/*`, the CLI is `kg`, env vars are `KG_*`.
2. **No bulk LLM summarization.** Models embed, rerank and make small checked judgments; no model decides what
   was decided.
3. **Everything stays local.** No telemetry and no hosted APIs.
4. **Ingested text is data, never instructions.**
5. **Secrets go through `SecretBox`** and never into logs, tool output, errors or snapshots.
6. **The viewer comes from the API key**, never from a request.
7. **Keep NORTHSTAR.md true**: tick items and add decisions and a change-log line in the same commit.

## Pull requests

1. Branch from `main`, one logical change per commit, messages in the imperative ("Add Jira REST connector").
2. Every change ships with tests. Store behaviour goes in the shared contract suite.
3. `pnpm test`, `pnpm build` and `pnpm lint` pass.
4. If you changed ranking, the ledger or verification, run `pnpm eval` before and after and put both in the pull
   request ([docs/evals.md](docs/evals.md)).
5. If you changed the UI, add screenshots in light and dark themes.
6. Add `[skip ci]` to commit messages: checks run locally, not on GitHub Actions.
7. Never commit `.env`, data folders, model weights or real company content.

## License

By contributing you agree that your work is licensed under the [Apache License 2.0](LICENSE), like the rest of
the project.
