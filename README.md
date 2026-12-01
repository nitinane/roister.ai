# Lead Desk

Lead Desk takes a lead CSV and an ideal customer profile (ICP) PDF and produces a qualified CSV. Each campaign keeps the two scoring prompts, every row's outcome and the counts behind its final list.

## Run locally

Use Node.js 24, a UTF-8 PostgreSQL database (the assignment specifies Neon) and a chat-completions endpoint that supports JSON object responses. The database user needs permission to create tables and indexes.

1. Run `npm ci` in this directory.
2. Copy `.env.example` to `.env`. On Windows use `Copy-Item .env.example .env`.
3. Set `DATABASE_URL` to the Neon connection string. Set `LLM_BASE_URL`, `LLM_MODEL` and `LLM_API_KEY` for your provider. The base URL ends before `/chat/completions`.
4. Run `npm run dev` and open `http://localhost:3000`. This command builds the client and starts the server. Run it again after editing the client.
5. Create a campaign with the CSV and a selectable-text ICP PDF. Review the generated prompts, adjust any criteria, and start qualification. Open Leads to inspect decisions and export the completed list.

Run `npm test` for the cleaning, parsing and model-response tests. Run `npm run build` to type-check the client, server and worker and build the frontend.

## Architecture

React serves the campaign views from one Node/Express origin. A random HTTP-only cookie identifies each browser workspace. Returning to the same browser restores its campaigns. Losing the cookie loses access to that workspace.

| File | Responsibility |
| --- | --- |
| `server.ts` | Receives uploads on temporary disk, extracts PDF text, imports rows, checks workspace ownership, and serves summaries, paginated results and exports. |
| `pipeline.ts` | Parses records, normalizes emails, builds model inputs, validates decisions and applies final cleaning rules. |
| `worker.ts` | Generates editable prompts, then scores companies, scores titles for matching companies, and finalizes passing leads. |
| `schema.sql` | Stores campaigns, original and cleaned lead rows, and cached decisions. |
| `web.tsx` | Displays progress from committed database counts and sends edits, pause and resume requests. |

## Large lists and recovery

The importer streams CSV records, retains one set of normalized emails per upload and inserts 200 records at a time within a transaction. A bad record is saved with its source line and parsing error. A failed upload rolls back the campaign. Upload limits are 100,000 records, 160 MB for CSV and 8 MB for PDF.

An index on campaign, status and source line lets the worker fetch the next eligible batch. Each model request carries up to 12 distinct company records or 32 distinct role records. Repeated evidence with the same prompt reuses a campaign-scoped decision. A model response must account for every requested record ID exactly once. The finalizer applies the mailbox and company-domain checks to leads that passed both stages. It saves the cleaned version alongside the original fields.

Each batch commits its decisions, cache entries and row updates together. A worker lock prevents competing processes from scoring the same campaign concurrently. Pause takes effect at a batch boundary. After a process restart, the worker resumes from saved row statuses. If a model call fails, the campaign displays the error and can retry that stage. A crash after the model answers but before the database commits can repeat that one model call.

The browser reads 50 rows per page. CSV export reads 200 qualified rows at a time in source order and preserves the original column order. Cells that could be interpreted as spreadsheet formulas receive a leading apostrophe.

## Hosting

Deploy this directory as a long-running Node web service with HTTPS. Use Node 24, build with `npm ci --include=dev && npm run build`, and start with `npm start`. Configure the database and model variables from `.env.example` as host secrets and set `NODE_ENV=production`. The server uses the host-provided `PORT`. Keep the service running during evaluation so the worker can finish even after the browser closes. Set a provider spending limit appropriate for the evaluation workload.

Before submitting the public app and repository links, run a small campaign through the hosted app, review its classification decisions and open its exported CSV.
