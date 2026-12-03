# Lead Desk

Qualify a contact list against a client's ideal customer profile (ICP). Upload a CSV and a profile PDF, review the two scoring prompts, then inspect the rows that passed or dropped out. The exported CSV contains the qualified contacts in their original column order.

![Completed campaign showing the company and title verdict for each contact](docs/images/lead-results.png)

*Example campaign with fictional contacts and fixed model responses. Mary qualifies. Owen works at a matching company but holds a different role. Sam's company fails the first check, so his title stays unscored.*

## Run locally

Use Node.js 24 and a UTF-8 PostgreSQL server bound to loopback. Create a dedicated local database such as `lead_desk_dev`. The local role needs permission to create tables and indexes. Use a separate disposable loopback database for integration tests.

```powershell
npm ci
createdb -h 127.0.0.1 -U lead_desk_local lead_desk_dev
createdb -h 127.0.0.1 -U lead_desk_local lead_desk_test
```

Create a local `.env` with the following settings. Substitute your local role, port and authentication details as needed. Before starting, check that both URLs use loopback. Shell variables override the file, so clear conflicting inherited values and leave `VERCEL` unset for the local worker.

```dotenv
DATABASE_URL=postgres://lead_desk_local@127.0.0.1:5432/lead_desk_dev
LLM_BASE_URL=http://127.0.0.1:3011/v1
LLM_API_KEY=local-mock
LLM_MODEL=openai/gpt-oss-20b
HOST=127.0.0.1
PORT=3010
```

```powershell
npm run db:init
npm run dev
```

Open **http://127.0.0.1:3010/**. The development command builds React, initializes the schema again idempotently, and runs Express and the worker in one process. Campaign processing requires a compatible provider on the configured local port.

To verify uploads, qualification, recovery, caching, token accounting and exports without live inference, run the tracked test suite. It starts its own temporary controlled provider and application and creates isolated PostgreSQL schemas.

```powershell
$env:TEST_DATABASE_URL = 'postgres://lead_desk_local@127.0.0.1:5432/lead_desk_test'
npm test
npm run build
git diff --check
```

The controlled test provider serves scripted responses and shuts down after the tests. It does not serve the manual app on port 3010. If you have the P24 local handoff, its separately running provider on port 3011 replays captured fixture inputs for the manual app. It has limited input coverage and cannot validate arbitrary PDFs, leads, or live model accuracy. The raw captures, local runner, local environment files, and credentials stay outside Git.

## Campaign workflow

1. **Import and clean.** Create a campaign with the lead CSV and a selectable-text ICP PDF. The importer records the original row number, normalizes the email, and marks blank, malformed and duplicate addresses. A bad CSV record gets its own error so processing can continue.
2. **Review the targeting criteria.** The model reads the PDF and generates separate company and title prompts. Edit them before starting. For the supplied ICP, check the active *Market Research & Consulting Firms* segment, its 51–200 employee range, North America or Europe, and the primary and secondary buyer titles.
3. **Score in order.** Company scoring uses attributes including industry, description, employee count and location. Only company passes enter title scoring. The worker submits the title, department and seniority against the saved title prompt.
4. **Apply the final checks.** A lead must pass both scoring stages. The finalizer then checks the mailbox provider and company domain and cleans names on qualified rows. A public mailbox can pass when the company itself uses that provider's domain.
5. **Inspect and export.** Overview reconciles the totals. Leads lets you combine status, company fit and title fit filters. Select a row's checkbox to inspect its source line, job title, outcome and any import error. A dash means that stage has no verdict. Export CSV downloads the full qualified list. The Prompts tab retains the criteria used for that campaign.

![Prompt review screen with separate editable company and buyer criteria](docs/images/prompt-review.png)

*The two prompts can be edited independently before scoring starts. The screenshot uses the same local demonstration campaign as the results table.*

Browse the other campaign screens: [Campaigns](docs/images/campaigns.png) · [Create Campaign](docs/images/create-campaign.png) · [Processing](docs/images/processing.png) · [Overview](docs/images/overview.png).

## Architecture

```mermaid
flowchart LR
    UI["React campaign workspace"] -->|"Uploads, prompt edits, queries"| API["Node.js / Express"]
    API -->|"Original rows and ICP text"| DB[("PostgreSQL · Neon")]
    API -->|"Wake after import or start"| W["Background worker"]
    W -->|"Unresolved inputs in token-sized batches"| M["Groq"]
    M -->|"Prompts or fit decisions"| W
    W -->|"Rules, workspace cache, usage and checkpoints"| DB
    DB -->|"Counts, pages and cleaned rows"| API
    API -->|"Progress and qualified CSV"| UI
```

The browser and API share one origin. An HTTP-only cookie identifies the workspace. To reopen its campaigns, use the same browser profile. Locally the Node process runs the worker. On Vercel a private queue consumer runs one database batch per invocation and schedules the next, so closing the browser does not interrupt scoring.

Prompt generation validates quotations from the uploaded ICP and stores structured rules alongside both editable prompts. The worker checks the approved prompt against its generated version before applying the structured rules. Explicit headcount, location and well-defined role constraints can resolve locally. Industry, business descriptions, custom instructions and conflicting evidence go through model scoring when they require interpretation.

| Source | What to follow |
| --- | --- |
| [server.ts](server.ts) | Upload transaction, workspace ownership, filters, summary and CSV response |
| [pipeline.ts](pipeline.ts) | Record parsing, email and name rules, model inputs and response validation |
| [worker.ts](worker.ts) | Rule evaluation, workspace cache, stage transitions and checkpoints |
| [model.ts](model.ts) | Compact scoring protocol, token estimates, adaptive batching and retries |
| [usage.ts](usage.ts) | Model request ledger, budget reservations and usage analytics |
| [schema.sql](schema.sql) | Campaigns, lead rows, verdicts and indexes |
| [web.tsx](web.tsx) | Prompt review, progress, row inspection and export |

### Large datasets and interrupted runs

CSV records stream from temporary disk into PostgreSQL in groups of 200. The importer keeps one in-memory set of distinct emails per upload. Limits are 100,000 records, a 160 MB CSV and an 8 MB PDF. The results table reads 50 rows per page. Export streams 200 qualified rows at a time.

The worker groups equivalent inputs and reuses decisions from the same workspace, stage, model, rubric and scoring policy. PostgreSQL transaction locks serialize concurrent cache misses. Company requests cap at 48 inputs and title requests at 128, with automatic splitting by estimated request size. `COMPANY_BATCH_SIZE` and `TITLE_BATCH_SIZE` can lower the row caps. `SCORING_REQUEST_TOKENS` defaults to 7,000, `MODEL_CONTEXT_TOKENS` to 131,072 and `MODEL_MAX_OUTPUT_TOKENS` to 8,192.

Valid model replies are saved to the workspace cache before campaign row updates commit. Missing or malformed replies retry the unresolved inputs. A Groq rate limit schedules a retry, and a campaign token budget pauses the campaign when its next planned request exceeds the allowance. Change the budget on the Prompts tab to resume. Overview distinguishes provider-reported usage, reasoning tokens and estimated usage for calls without a complete usage report. Campaign viewing and export consume zero model tokens.

See [optimization results and reproduction steps](docs/token-optimization.md) for baseline comparisons, migration details, and the limits of offline validation.

## Evaluation checks

The brief specifies evaluation with the supplied list and a larger list of the same structure. These checks translate its requirements into observable results. Use the assignment's [sample CSV](https://drive.google.com/file/d/12aKuihHGMnJW21Tq_ahVDz6p_JX5qZXq/view) and [ICP PDF](https://drive.google.com/file/d/1RtsTcoR5cbp6tIVpVKRzIYxmIKxheJnu/view).

| Check | How to evaluate it | Expected result |
| --- | --- | --- |
| Preprocessing | Upload the supplied CSV and inspect Overview. | 337 imported, 114 blank, 6 malformed, 7 duplicate, 0 parse errors and **210 eligible for company scoring**. |
| Import recovery | Put a record with too few fields between two valid records. | The row appears under Import error with its source line and reason. The following lead is processed. |
| Prompt generation and edits | Compare the two generated prompts with the active segment in the PDF. Edit a criterion and start. | Prompts retains the edited text used for the run. Review a few company and title decisions against those criteria. |
| Stage ordering | Filter Company fit to No fit and Title fit to Unscored. | Company rejections have no title verdict. Only rows with two fit verdicts reach the domain checks. |
| Domain and name rules | For otherwise passing leads, try a Gmail address at Acme, a Gmail address at Gmail, and an acme.io address at acme.com. | The first drops as personal. The provider exception and same-company TLD variation pass. “Dr. Mary Ann” exports as “Mary”. “Jane Smith” stays intact. |
| Persistence and export | Refresh a completed campaign and select Qualified. Count data records in the downloaded CSV. | Export count equals Final qualified leads. Original headers and source order are preserved. |
| Scale and recovery | Run a larger CSV, pause mid-stage, resume, and restart the service after a batch commits. | Committed rows retain their verdicts. Processing finishes and the export reconciles with the saved list. |

An input with insufficient evidence is visible in Leads and Overview at the stage where it stopped. Other leads continue to qualify, and the CSV contains only fully qualified leads.

For a completed run, **after cleaning = company fit + company no fit + insufficient company evidence**, **company fit = title fit + title no fit + insufficient title evidence**, and **title fit = personal email + domain mismatch + qualified**.

The local scale test uploaded a 30,000-row fictional CSV through the chunked HTTP API, qualified leads against a fictional ICP and exported all 29,995 qualified rows. The campaign completed with one company and one title marked as insufficient evidence. The test used PostgreSQL and a controlled model with repeated scoring inputs. Live throughput for a file with mostly unique scoring inputs depends on provider capacity.

## Deployment and submission

Connect the GitHub repository to Vercel as a Vite project, select Node 24 and configure the four database and model variables above for Production. The deployment configuration serves the frontend from `dist`, routes campaign requests to Express and registers the qualification queue consumer. The browser splits uploads larger than 3 MiB into 2 MiB parts. API instances stage these in Neon and assemble them for import. Consumed parts are removed; a later upload clears abandoned parts older than an hour.

On a conventional Node host, build with `npm ci --include=dev && npm run build` and run `npm start` as a persistent service.

The submission requires the public repository and a working app URL that stays available throughout evaluation. Before submitting, open the hosted app in a fresh browser workspace and run the supplied files through prompt review, scoring and CSV export.
