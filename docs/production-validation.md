# P8 production validation

**Verdict: READY for production deployment approval.** P8.4 passed live held-out accuracy and local release checks. P9 passed on the dedicated Neon staging branch. Production deployment requires explicit approval.

## Local evidence

- All 23 tests passed against disposable PostgreSQL, including concurrent cache reuse, workspace isolation, budget reservation and pause, checkpoint recovery after a rate limit, and existing CSV compatibility.
- Campaign details, result reads and CSV export made zero model requests in the HTTP regression test.
- TypeScript checks for the app and benchmark, the production Vite build and `git diff --check` passed.
- Concurrent initialization of an empty database reproduced PostgreSQL error `23505`. The initializer now takes a schema-scoped advisory lock in the migration transaction. Fresh installation and upgrade from `4b92d18` both passed two concurrent invocations followed by a repeat. The upgrade preserved an existing completed campaign.

## Live comparison protocol

The 24 fictional leads in `bench/validation-fixture.tsv` have manual company, title and final labels. They cover size boundaries, a geography rejection, duplicate company evidence, semantic service distinctions and ambiguous job titles. Composite titles qualify when the target function is explicit. An associate director or an assistant to a manager falls outside the specified authority level.

The runner uses the actual baseline and optimized workers against isolated local schemas. Both start from the same reviewed rubric and use Groq GPT-OSS 20B with low reasoning effort. The optimized worker receives structured rules for the same criteria. Prompt generation is outside this controlled scoring comparison. A fresh campaign in the same optimized workspace then repeats the inputs.

| Run | Mock requests | Mock retries | Final label matches |
| --- | ---: | ---: | ---: |
| Baseline | 3 | 0 | 24/24 |
| Optimized cold | 2 | 0 | 24/24 |
| Optimized warm | 0 | 0 | 24/24 |

The admission estimate for the mock run was 27,618 tokens including completion allowances. For the live run, the harness allows up to eight dispatches and imposes a 2,048 completion-token limit per request. It stops dispatching when the combined conservative estimate would exceed 36,000 tokens. The estimate counts the serialized request at one token per byte plus a formatting allowance. Groq's reported totals determine actual usage. The warm-cache run blocks inference before network dispatch. The runner prints per-stage request data, missing usage fields, latency, repeats and row-level label differences.

With `TEST_DATABASE_URL` pointing to a disposable local database and `TEST_BASELINE_DIR` pointing to an installed checkout of `4b92d18`, run `node bench/live-validation.ts --mock`. After live approval and with the Groq credential in the environment, use `--live`. The benchmark inputs and model measurements contain no real lead data.

## Live Groq results

One approved benchmark completed all three arms. It dispatched six requests with a conservative admission estimate of 31,523 tokens. Groq reported 5,617 actual tokens across both cold arms. Reasoning tokens are included in completion tokens.

| Run | Input | Completion | Total | Reasoning | Requests | Retries | Campaign elapsed | Mean request latency |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline `4b92d18` | 2,153 | 1,208 | 3,361 | 958 | 3 | 0 | 2,848 ms | 902 ms |
| Optimized cold | 1,298 | 958 | 2,256 | 700 | 3 | 1 | 2,458 ms | 755 ms |
| Optimized warm | 0 | 0 | 0 | 0 | 0 | 0 | 36 ms | — |

The optimized cold run saved **1,105 tokens (32.9%)**. Baseline request latencies were 753, 1,062 and 891 ms. Optimized latencies were 965, 586 and 713 ms. All six requests returned HTTP 200. One optimized company request repeated evidence after a response validation retry. The aggregate log does not identify the exact validation failure.

| Run | Company labels | Title labels among company fits | Final labels | Unresolved |
| --- | ---: | ---: | ---: | ---: |
| Baseline | 24/24 | 17/17 | 24/24 | 0 |
| Optimized cold | 24/24 | 16/17 | 23/24 | 0 |
| Optimized warm | 24/24 | 16/17 | 23/24 | 0 |

**Lead 20, Modal Research.** The company sells market intelligence and meets the size and geography requirements. Its contact is Director of Strategic Partnerships. The title establishes partnerships responsibility and director seniority. It provides no evidence of direct sales leadership or of VP-level strategy ownership. The manually labeled title rejection is supported. The local title parser routes this title to Groq, so the optimized cold result reflects a model false positive. The warm run replayed the stored result. The benchmark captured the verdict and timing, so the precise reason for the model's decision remains unknown. No additional live run was performed.

## Staging and release procedure

A dedicated staging Neon connection was unavailable. Staging migration, campaign persistence, isolation, accounting, export and smoke checks remain pending. The regression suite and migration checks ran against disposable local PostgreSQL. Production remained untouched.

1. Confirm the target Neon project and branch are dedicated to staging. Run `npm run db:init` against that connection twice and run two invocations concurrently to verify repeatability. Exercise upload, qualification with a controlled provider, token reservations, workspace separation, and export.
2. Before an approved production release, capture the current application deployment and the database recovery point. Vercel runs `db:init` before the bundle build and can commit the additive schema even if the later build fails. The initializer serializes concurrent changes within the target schema and rolls back failed DDL.
3. If application rollback is needed, restore the previous application deployment and retain the additive schema, model ledger and campaign checkpoints. Any proposed database restore requires separate review because restoring a recovery point can discard later campaign writes.

The live benchmark logs contained aggregate metrics and fictional fixture ID 20. The captured output contained no credentials or actual lead data. Settle the title false positive and verify it before sign-off. A further live run needs separate approval.

The review confirmed that budget admission uses an atomic database reservation and that workspace cache writes commit independently of lead updates. A provider timeout with no usage report retains an estimated charge. An explicit insufficient-evidence reply leaves the lead unresolved and can require source or rubric review before the campaign completes.

## P8.1 title correction

The baseline system instruction explicitly required every mandatory condition and treated missing evidence as a rejection. The previous compact instruction deferred to the rubric and accepted a bare fit code. A positional round-trip test confirms that the title, department, seniority and full reviewed rubric survived compression, including missing metadata slots. Lead 20 reached Groq because the local parser did not recognize strategic partnerships as a function. The live output did not capture a reason for the model's verdict.

The title evaluator now treats partnerships, strategy, business development and sales as distinct functions. It evaluates function and authority as a pair against each eligible role. Conflicting metadata remains uncertain when either reading could match. For lead 20, neither a partnerships director nor a strategy director meets the rubric. A director of partnerships does match the alternative partnerships ICP in the regression suite. Edited and compound rubric requirements continue through the model with their original wording.

A model fit now carries short quotes for both function and authority. The validator checks the quotes against the relevant supplied fields. It records response failure categories and counts without input values or model text. Valid rows still checkpoint before unresolved rows retry. The title cache keys use `title-v3`. Prior title decisions are ineligible for reuse under that policy. Company and prompt-generation cache keys retain their previous version, and historical campaign rows are preserved.

All 27 tests passed with loopback PostgreSQL. TypeScript, the Vite build and `git diff --check` passed. The mock title revalidation matched all 21 company-pass fixture labels with one cold request and zero warm requests. The separate transport benchmark estimated 6,978 title tokens across 256 decisions versus 5,636 under the previous compact protocol and 17,200 under the baseline. This measures the cost of evidence on that fixture. Live savings for the corrected protocol remain unmeasured.

The expanded fixture has 28 fictional leads. `node bench/live-validation.ts --mock --title-only` seeds the 21 verified or manually labeled company passes in disposable PostgreSQL and exercises corrected title scoring, finalization and the same-workspace warm repeat. The approved live comparison remains a historical measurement. For revalidation, the proposed limits are **10,000 conservatively estimated tokens, three requests, and 2,048 completion tokens per request** using GPT-OSS 20B with low reasoning. The mock run reserved an estimated 4,859 tokens. `--live --title-only` requires separate approval. Staging verification still requires a dedicated Neon connection.

## P8.2 targeted live revalidation

The authorized title-only run used the expanded fictional fixture and seeded the 21 company passes. No company model calls were made. The fresh schema isolated the run from old cache entries, and the cache version regression independently confirms that the current title policy cannot look up old title verdicts. The alternative partnerships ICP passed in the automated tests.

| Run | Title labels matched | Incorrect | Unresolved | Input | Completion | Reasoning¹ | Total | Requests | Retries | Validation failures | Campaign elapsed |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Cold | 19/21 | 2 | 0 | 494 | 387 | 298 | 881 | 1 | 0 | 0 | 1,226 ms |
| Warm | 19/21 | 2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 29 ms |

¹ Reasoning tokens are included in completion tokens. Groq returned HTTP 200 in 956 ms. The harness reserved an estimated 4,859 tokens of the 10,000 limit. This workload covers titles only. The prior full-pipeline token totals describe a different workload.

- **Lead 20, Director of Strategic Partnerships:** Correctly rejected under the sales and strategy authority requirements.
- **Lead 16, Regional Sales Manager:** False negative. The title establishes the sales function and manager authority. The regional scope is compatible with the Sales Manager requirement.
- **Lead 27, VP of Partnerships and Sales:** False positive. The title establishes sales and partnerships at VP level. The rubric allows VP of Strategy and the specified sales director and manager roles. It does not establish a qualifying function and authority pair.

The model response passed structural and substring evidence validation. Lead 27 shows that an exact quote can still be semantically insufficient. The runner logged no raw quotes, so the specific excerpts and model rationale cannot be audited from this run. The warm request guard allowed zero network calls and reused the cold decisions, including both errors.

All 27 tests passed with loopback PostgreSQL. TypeScript, the production build and `git diff --check` passed. The benchmark output exposed only aggregate usage and fictional row IDs. No staging connection was available. The Vercel build invokes the serialized additive initializer before the bundle build. The documented rollback restores the previous application deployment and retains additive schema and campaign checkpoints. No benchmark rerun, production migration or deployment was performed.

## P8.3 deterministic title eligibility

The previous parser treated a regional scope prefix and a shared VP authority across named functions as unrecognized. Both records went to the semantic verdict path. Groq rejected Regional Sales Manager and approved VP of Partnerships and Sales. Literal quote validation could establish the presence of text, but did not enforce that one role satisfied the paired requirements. The archived run does not contain the original quotes or an explanation.

For supported approved rules, the current worker parses authority and function together, retaining scope and modifiers. Exact authority is the default. Minimum authority is applied only when the requirements explicitly say “or higher” and a supported level comparison is available. Alternatives are compared separately. Compound titles preserve their pairings, and supported exclusions apply before any pass. Unsupported conjunctive or custom requirements keep the original semantic rubric. Missing or materially conflicting evidence remains unresolved unless an explicit structured policy resolves it.

When the local parser cannot reliably separate a title, the model proposes exact role spans or marks the input uncertain. The worker validates full title coverage, recognized separators and metadata consistency, parses each full span locally, and applies the same eligibility rule. It never uses a model fit code on this path. Direct model extraction does not resolve missing authority or override contradictory evidence. In particular, an unresolved title can still leave the campaign checkpoint awaiting review.

The title cache uses `title-v4` with structured rules and policy included in the title cache input. Company and prompt-generation keys retain their previous format. Historical completed campaigns are preserved. Existing counters record local and cache decisions. Two additive counter columns track decisions based on extracted facts and semantic fallback. Only the fictional benchmark logs proposed evidence spans.

| Local PostgreSQL benchmark | Matches | Local leads (distinct) | Extracted facts | Semantic fallback | Unresolved | Cold / warm calls |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Original expanded title fixture | 21/21 | 21 (20) | 0 | 0 | 0 | 0 / 0 |
| Separate held-out title fixture | 4/4 | 0 | 4 | 0 | 0 | 1 mocked / 0 |

The original title fixture used zero model tokens. The held-out fixture reserved an estimated 3,651 tokens including the 2,048 completion allowance. The corrected implementation has no new live token measurement. All 29 tests passed with loopback PostgreSQL, including company, export, concurrency and budget checks. TypeScript, Vite and `git diff --check` passed.

Run `node bench/live-validation.ts --mock --title-only` and `node bench/live-validation.ts --mock --held-out` with the disposable local database. For live revalidation, propose a single `--live --held-out` run using GPT-OSS 20B at low reasoning with **at most two requests, 6,500 estimated admission tokens and 2,048 completion tokens per request**. The warm repeat blocks inference. Await separate approval for that run. Dedicated staging Neon verification is still pending.

## P8.4 final live held-out validation

The single authorized `--live --held-out` run used the four frozen fictional labels and a disposable loopback PostgreSQL schema. Groq extracted facts. The worker validated the full spans and decided eligibility against the approved ICP locally. Company passes were seeded, so there were zero company model calls.

| Fixture and run | Matches | Incorrect | Unresolved | Local decisions¹ | Extracted-fact decisions | Cache decisions | Inference requests |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Held-out live, cold | 4/4 | 0 | 0 | 0 | 4 | 0 | 1 |
| Held-out live, warm | 4/4 | 0 | 0 | 0 | 0 | 4 | 0 |
| Expanded fixture, cold and warm, each | 21/21 | 0 | 0 | 20 | 0 | 0 | 0 |

¹ The expanded fixture contains 20 distinct title inputs for 21 leads. Semantic fallback was unused in every run.

| Fictional lead | Validated extracted spans | Eligibility |
| --- | --- | --- |
| 31 | Regional Director of Sales · VP of Partnerships | Pass. The sales director role qualifies independently. |
| 32 | VP of Sales · Director of Strategy | Reject. Neither role has the eligible function and authority pair. |
| 33 | Deputy Director of Sales · Partnerships Analyst | Reject. The deputy modifier stays attached to the sales director role. |
| 34 | Global Sales Manager · VP of Strategy | Pass. Each role independently satisfies an approved alternative. |

The cold request used **275 input and 260 completion tokens, 535 total**. The 192 reasoning tokens were included in completion. Admission was estimated at 3,651 tokens out of 6,500. The request returned HTTP 200 in 799 ms. Cold and warm campaign elapsed times were 970 ms and 40 ms. There were zero retries and response validation failures. Warm inference used zero tokens. Logs contained usage metrics and fictional title evidence, with no credentials or real lead data.

All 29 automated tests passed with disposable PostgreSQL, along with application and benchmark TypeScript checks, the production build and `git diff --check`. Deployment and rollback review confirmed that Vercel runs the serialized additive initializer before the bundle build and that an application rollback retains additive schema and campaign checkpoints. No dedicated staging connection was available for P8.4. Production writes and deployment remain pending separate approval.

## P9 staging identity gate

`STAGING_DATABASE_URL` is now configured and its Neon endpoint differs from the configured production endpoint. The Neon project and branch that own the endpoint could not be verified from available control-plane credentials or the browser. The staging run stopped before connecting or applying migrations. Staging migration, connectivity, persistence, isolation, caching, budgeting, recovery and HTTP smoke checks remain pending.

The current initializer passed two sequential and two concurrent runs against an isolated localhost PostgreSQL schema. An existing fictional completed campaign was retained, and the current title-provenance columns were present. All 29 local tests, application and benchmark TypeScript checks, the production build and `git diff --check` passed. No live inference or deployment occurred.

The operator subsequently supplied and confirmed the dedicated staging identity below.

## P9 staging verification complete

| Identity | Confirmed value |
| --- | --- |
| Project | `fragrant-pond-45838180` |
| Branch | `staging` / `br-steep-heart-bicy7jed` |
| Compute | `ep-tiny-cloud-bii88uzu` |

The compute ID in `STAGING_DATABASE_URL` matched the operator-confirmed endpoint after normalizing the pooler suffix. The configured production endpoint differed. Staging connections used full TLS verification. The configured pooled URL passed a read-only connectivity probe and ran migrations. Staging smoke tests used the direct hostname of the same compute because the pooler rejected the isolated-schema startup option.

| Check | Staging result |
| --- | --- |
| Additive migrations | Two sequential and two concurrent invocations of the existing initializer passed. The ledger and title provenance columns were present. The staging application schema had zero pre-existing campaigns. |
| Application and persistence | A local app connected to staging, uploaded a fictional CSV and ICP PDF, reviewed prompts, qualified the leads and fetched persisted results through the HTTP API. |
| Export compatibility | The qualified CSV matched the byte-for-byte expected output. A seeded legacy completed campaign retained its historical CSV, and a different workspace received HTTP 404. Results and exports made zero model calls. |
| Cache and isolation | Concurrent equivalent company inputs shared one controlled-provider decision within a workspace. A different workspace needed its own decision. The held-out title fixture matched 4/4, then reused all four `title-v4` decisions with zero warm requests. The expanded title fixture matched 21/21 with zero requests in both runs. |
| Accounting and budget | Concurrent reservations respected the budget. The tests verified reported and estimated charges. A fictional upload paused at zero budget before dispatch, then resumed over HTTP after increasing the allowance, completed, and exported successfully. |
| Checkpoint recovery | After a simulated rate limit, the worker retained the accepted row and submitted only the remaining input after the cooldown. |
| Local release checks | All 29 tests passed. Application and benchmark TypeScript checks, the production build, and `git diff --check` passed. |

The controlled provider and disposable staging schemas kept smoke tests separate from existing data. The test schemas and temporary runners were cleaned up. No live Groq calls, production writes, or deployment occurred during P9.

For an approved deployment, record the current Vercel deployment and database recovery point. The Vercel build runs the additive, serialized initializer before the bundle build. To roll back the application, restore the previous Vercel deployment and retain the additive database schema and campaign checkpoints. A database restore requires separate review because it can discard later writes.
