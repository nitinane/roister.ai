# Roister.ai Lead Desk

Lead Desk qualifies uploaded contacts against an ideal customer profile (ICP). Sales teams can review company and buyer requirements, see where each lead passed or stopped, and export qualified contacts in the original CSV column order.

This repository is the engineering assessment submission. It contains the application, schema, regression tests, fictional examples, and reproducible transport benchmark.

[Live application](https://roister-lead-qualification.vercel.app/)

![Leads view showing company and title decisions](docs/images/lead-results.png)

![Overview showing qualification totals](docs/images/overview.png)

## Qualification pipeline

1. Upload a CSV and a selectable-text ICP PDF. The importer validates email addresses and records duplicate or malformed rows without stopping the rest of the import.
2. Review the generated company and contact rubrics. The application grounds extracted criteria in the PDF and retains the original source.
3. Score company eligibility first, then evaluate contacts at passing companies. Deterministic checks resolve supported geographic, headcount, and role rules. Unresolved semantic criteria use grounded provider scoring. Missing evidence can produce an insufficient-evidence outcome.
4. Apply the final email-domain check to leads that pass both stages. Inspect outcomes in Overview and Leads, then download the qualified CSV.

## Architecture and operational boundaries

React and Vite serve the frontend. Node.js and Express handle uploads and campaign reads. PostgreSQL stores campaign rubrics, original leads, verdicts, caches, and the token ledger. Locally the Express process runs the worker. Production uses Vercel functions and a queue, Neon PostgreSQL, and Groq GPT-OSS 20B.

```mermaid
flowchart LR
    Browser[React workspace] --> API[Express API]
    API --> DB[(PostgreSQL)]
    API --> Worker[Qualification worker]
    Worker --> DB
    Worker --> Provider[Chat-completions provider]
```

- The company stage uses company evidence. The title stage uses contact evidence, and the application combines both verdicts. Provider replies must pass strict schema, row ID, and evidence checks before checkpointing. Mixed source conditions that cannot be assessed safely can remain uncertain.
- Batches deduplicate equivalent evidence and omit locally resolved requirements where safe. Owner-scoped cache keys bind evidence, approved rubric, model settings, and stage version. The current namespaces are `prompts-v4`, `company-v8`, and `title-v5`. Version changes invalidate affected lookups while preserving historical records.
- The worker checkpoints accepted decisions and retries unresolved work within request and budget limits. Rate limits persist a retry time. Ambiguous provider failures can retain estimated token charges. Reads and CSV exports trigger zero inference.
- An HTTP-only workspace cookie scopes campaign access. Use the same browser profile to reopen campaigns. Local databases and provider endpoints should stay on loopback. Vercel runs the schema initializer during build, so verify the target database and record the previous deployment and recovery point before a release.

## Local setup

Use Node.js 24 and a UTF-8 PostgreSQL server bound to loopback. Use a dedicated development database and a separate disposable integration-test database. The local role needs permission to create tables, indexes, and test schemas.

```powershell
npm ci
createdb -h 127.0.0.1 -U lead_desk_local lead_desk_dev
createdb -h 127.0.0.1 -U lead_desk_local lead_desk_test
```

Create an ignored `.env` file. Adjust the local role, connection port, and authentication to match your setup. Clear conflicting inherited environment variables before running the commands, and leave `VERCEL` unset for the local worker.

```dotenv
DATABASE_URL=postgres://lead_desk_local@127.0.0.1:5432/lead_desk_dev
LLM_BASE_URL=http://127.0.0.1:3011/v1
LLM_API_KEY=local-mock
LLM_MODEL=openai/gpt-oss-20b
HOST=127.0.0.1
PORT=3010
```

`DATABASE_URL` selects PostgreSQL. `LLM_BASE_URL`, `LLM_MODEL`, and `LLM_API_KEY` select the server-side provider. The example key is a dummy value for a compatible loopback provider. `HOST` and `PORT` select the app listener. Keep provider keys out of client configuration and Git.

```powershell
npm run db:init
npm run dev
```

Open **http://127.0.0.1:3010/**. The dev command builds the frontend, initializes the schema idempotently, and starts Express and its worker. A standalone manual qualification run requires a compatible provider at the configured endpoint.

## Fictional sample and tests

Use [the 18-lead CSV](fixtures/roister_test_leads_domain_matched.csv) and [ICP PDF](fixtures/roister_test_icp.pdf). The CSV has matching fictional email and company domains. To run the sample offline from a clean checkout, point the integration harness at a disposable loopback database.

```powershell
$env:TEST_DATABASE_URL = 'postgres://lead_desk_local@127.0.0.1:5432/lead_desk_test'
node --test export.test.ts
npm test
npm run build
git diff --check
```

The HTTP test starts a temporary application and controlled provider, uploads the sample, reviews and starts the campaign, and verifies cold and warm results and exact CSV bytes. It also exercises retry paths and checks a separate domain-mismatch fixture. To run manually with a configured provider, create a campaign, upload both files, review the generated rubrics, start qualification, and compare Leads and the export with this table.

| Expected result | Leads |
| --- | --- |
| Qualified and exported | Test01, Test02, Test05, Test06, Test14, Test18 |
| Company rejection | Test07, Test08, Test09, Test10 |
| Title rejection | Test03, Test04, Test11, Test12, Test13, Test15 |
| Insufficient company evidence | Test16 |
| Insufficient title evidence | Test17 |

The controlled provider uses scripted fixture responses, shuts down after the tests, and does not serve the manually started app. Its results cover the tested inputs. They do not measure live model quality.

## Measured results and limitations

All **46 automated tests** passed with local PostgreSQL. A reviewed live staging run matched **18 of 18 expected outcomes**. Across the two tested cold campaigns, provider-reported tokens fell **58.2%**, from **4,251 to 1,776**, and requests fell from **four to two**. The later run used **zero title inference requests** and cost approximately **$0.00024** at the model-card rates used for that run. Preparation also succeeded on its first request, which contributed to the reduction.

These figures describe one fictional fixture and two observed runs. Accuracy, usage, and cost vary with the profile, evidence, provider responses, and cache state. PDFs require selectable text. Ambiguous roles or missing company evidence can leave leads unresolved. See the [offline transport benchmark](docs/token-optimization.md) for payload comparisons and reproduction commands.
