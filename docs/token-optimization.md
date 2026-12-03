# Groq token optimization

| Phase | Implementation |
| --- | --- |
| P1 | Workspace-scoped SHA-256 keys bind the model, reasoning and output settings, approved prompt, policy version and normalized evidence. PostgreSQL advisory locks prevent duplicate concurrent inference. The cache preserves full descriptions and firmographics used to distinguish similarly named companies. |
| P2 | Generated prompts carry grounded structured rules for company and role criteria. Explicit headcount and geography restrictions can resolve locally. Semantic industry, business and custom inclusion or exclusion requirements remain in the rubric until they can be evaluated with evidence. |
| P3 | Batches send field names once and use positional rows. Replies use row IDs, decision codes and short exact evidence for company fits. Valid results are checkpointed before retrying missing, duplicated or invalid decisions. |
| P4 | Local title rules check recognized aliases, function, authority and corroborating metadata. Ambiguous, conflicting and compound titles go through model scoring. |
| P5 | Token estimates bound request size alongside row and context limits. Context and response errors split batches. Temporary errors use bounded retries and provider cooldowns are persisted. |
| P6 | The dashboard reports tokens, latency, retries, cache hits, local decisions and deduplication. The ledger reserves estimated usage before sending requests. Exhausted budgets pause at a checkpoint. |
| P7 | A frozen baseline, simulated provider and manually labeled fictional fixtures cover protocol, accuracy and export parity. Real PostgreSQL tests cover concurrent reuse, workspace isolation, retry checkpoints, legacy exports and budget admission. |

## Offline results

The transport benchmark compares commit `4b92d18` with the compact transport across 96 company and 256 title decisions. Input estimates use UTF-8 payload sizes and a fixed overhead. Output estimates cover the structured reply. Reasoning tokens and real Groq latency require live measurements.

| Stage | Baseline input / output estimate | Optimized input / output estimate | Requests before → after | Estimated tokens per decision at tested optimized caps |
| --- | ---: | ---: | ---: | --- |
| Company | 12,221 / 552 | 5,284 / 548 | 8 → 2 | 85.46 at 12, 69.00 at 24, 60.75 at 48 |
| Title | 16,152 / 1,048 | 5,022 / 614 | 8 → 2 | 28.96 at 32, 24.24 at 64, 22.02 at 128 |

Estimated transport usage fell from 29,973 to 11,468 tokens, a 61.7% reduction on this fixture. One omitted reply ID triggered 12 or 32 repeated rows in the baseline and one repeated row in the optimized transport. Both transports reproduced all 352 fixture labels with the simulated model.

The HTTP fixture matched all three company labels, both title labels and the qualified CSV in both versions. Model requests fell from three to one. Payloads fell from 4,589 to 2,578 input bytes and 302 to 259 reply bytes. The optimized run made four distinct local decisions and reused one decision across duplicate company evidence. The concurrent-cache fixture recorded one workspace hit out of two distinct campaign evaluations of the same input, plus one in-batch duplicate. An identical input in another workspace required a separate evaluation.

## Reproduce

```powershell
npm.cmd ci
npm.cmd test
npm.cmd run build
node bench/batches.ts
$env:TEST_DATABASE_URL = 'postgres://roister_test@127.0.0.1:55439/postgres'
npm.cmd test
```

The database tests require a disposable localhost PostgreSQL instance and create isolated schemas. To rerun the HTTP baseline, set `TEST_BASELINE_DIR` to a checkout of `4b92d18` with its dependencies installed, then run `node --test export.test.ts`.

## Migration and deployment

`schema.sql` adds nullable campaign rules and budget fields, a token balance ledger, model request records and per-stage counters. The cache and existing campaign, lead and export tables remain usable. The policy key version prevents reuse of verdicts from the prior scoring policy.

Run `npm run db:init` against staging and `npm run build` before deployment. For Vercel, the existing build command applies the additive schema before the bundle is served. Production schema changes require approval before deploying this revision.

The offline regressions establish fixture and CSV parity. These offline results estimate transport size. The README reports a separate live staging run on the 18-lead sample. Unresolved evidence can require a revised rubric or source data. A provider request that loses its response retains an estimated charge, and provider-reported usage can exceed a reservation if the input estimate is low. The repository has no lint script.
