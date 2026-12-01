# Lead Desk

Qualify a contact list against a client's ideal customer profile (ICP). Upload a CSV and a profile PDF, review the two scoring prompts, then inspect the rows that passed or dropped out. The exported CSV contains the qualified contacts in their original column order.

![Completed campaign showing the company and title verdict for each contact](docs/images/lead-results.png)

*Example campaign with fictional contacts and fixed model responses. Mary qualifies. Owen works at a matching company but holds a different role. Sam's company fails the first check, so his title stays unscored.*

## Run locally

Use Node.js 24, a UTF-8 PostgreSQL database on Neon and a chat-completions model that supports strict JSON Schema responses. The database role needs permission to create tables and indexes.

```sh
git clone https://github.com/nitinane/roister.ai.git
cd roister.ai
npm ci
```

Copy `.env.example` to `.env` with `cp .env.example .env` or, in PowerShell, `Copy-Item .env.example .env`.

| Setting | Value |
| --- | --- |
| `DATABASE_URL` | Neon connection string, including its SSL parameters |
| `LLM_BASE_URL` | Groq endpoint, defaults to `https://api.groq.com/openai/v1` |
| `LLM_MODEL` | Defaults to `openai/gpt-oss-20b` for prompt generation and both scoring stages |
| `LLM_API_KEY` | Server-side key from your [Groq console](https://console.groq.com/keys) |
| `PORT` | Local HTTP port, default 3000 |

Use a Groq Free Plan organization for free inference within its request and token allowances. Large campaigns may span more than one quota window. On a provider rate limit, the worker saves the retry time in Neon and resumes from the last committed batch automatically. The campaign page shows the scheduled retry time. [Groq rate limits](https://console.groq.com/docs/rate-limits)

Run `npm run dev` and open **http://localhost:3000**. This builds the React client, initializes the schema and starts Express and its worker. Run `npm test` for the pipeline checks and `npm run build` to type-check the project and build the client.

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
    W -->|"ICP or batch of company / role attributes"| M["Chat model API"]
    M -->|"Prompts or fit decisions"| W
    W -->|"Commit batch outcomes and cache"| DB
    DB -->|"Counts, pages and cleaned rows"| API
    API -->|"Progress and qualified CSV"| UI
```

The browser and API share one origin. An HTTP-only cookie identifies the workspace. To reopen its campaigns, use the same browser profile. Locally the Node process runs the worker. On Vercel a private queue consumer runs one database batch per invocation and schedules the next, so closing the browser does not interrupt scoring.

Prompt generation extracts quotations from the uploaded ICP for each targeting dimension and checks them against its text. It builds the two editable instructions from those fields. Scoring requires one verdict per input ID. Both stages use the same approved prompt throughout a campaign.

| Source | What to follow |
| --- | --- |
| [server.ts](server.ts) | Upload transaction, workspace ownership, filters, summary and CSV response |
| [pipeline.ts](pipeline.ts) | Record parsing, email and name rules, model inputs and response validation |
| [worker.ts](worker.ts) | Stage transitions, per-campaign scoring cache and batch checkpoints |
| [schema.sql](schema.sql) | Campaigns, lead rows, verdicts and indexes |
| [web.tsx](web.tsx) | Prompt review, progress, row inspection and export |

### Large datasets and interrupted runs

CSV records stream from temporary disk into PostgreSQL in groups of 200. The importer keeps one in-memory set of distinct emails per upload. Limits are 100,000 records, a 160 MB CSV and an 8 MB PDF. The results table reads 50 rows per page. Export streams 200 qualified rows at a time.

The worker fetches eligible rows by campaign, stage and source line. A batch contains up to 12 company records or 32 role records. Identical evidence and prompts reuse a verdict within that campaign. Model latency therefore depends on the number of distinct inputs as well as provider rate limits.

Each batch commits row updates and cache entries together. Pause takes effect between batches. A restart picks up the next eligible rows from PostgreSQL. If the provider answers just before a process crash, that uncommitted batch can incur another API call.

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

For a completed run, **after cleaning = company fit + company no fit**, **company fit = title fit + title no fit**, and **title fit = personal email + domain mismatch + qualified**. These checks also work on an evaluator's unfamiliar dataset.

Local verification covered the supplied CSV and a 30,000-row synthetic upload with repeated scoring inputs using PostgreSQL and a test model endpoint. Those runs exercised processing and export. Live classification quality still needs a review against the ICP using the deployment's configured model.

## Deployment and submission

Connect the GitHub repository to Vercel as a Vite project, select Node 24 and configure the four database and model variables above for Production. The deployment configuration serves the frontend from `dist`, routes campaign requests to Express and registers the qualification queue consumer. The browser splits uploads larger than 3 MiB into 2 MiB parts. API instances stage these in Neon and assemble them for import. Consumed parts are removed; a later upload clears abandoned parts older than an hour.

On a conventional Node host, build with `npm ci --include=dev && npm run build` and run `npm start` as a persistent service.

The submission requires the public repository and a working app URL that stays available throughout evaluation. Before submitting, open the hosted app in a fresh browser workspace and run the supplied files through prompt review, scoring and CSV export.
