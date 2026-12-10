# MineTech

MineTech is a mining operations intelligence platform built for mining operations. The current implementation includes two local AI workflows, PostgreSQL persistence, a Next.js App Router frontend, structured API logging, and a small benchmark harness for repeatable validation.

It currently provides:

1. Operational incident triage for mining site reports.
2. A retrieval-augmented knowledge base for safety and operations documents.
3. Local-first chat storage, source citations, and incident management UI.
4. Benchmark scripts for triage and RAG scenarios.
5. Automatic browser-based chat history for the RAG workflow.

## Highlights

- Triage raw incident text into structured records with a local Ollama model.
- Persist triaged incidents in PostgreSQL and browse them in a filterable dashboard.
- Ingest documents into a knowledge base with PostgreSQL + pgvector.
- Ask grounded questions against indexed site documents.
- See citations inline and open the cited source document from the chat UI.
- Save chat transcripts locally in the browser and start a fresh chat.
- Rate limit the API routes to avoid accidental bursts.
- Emit structured request logs for triage and RAG requests.
- Validate the main AI flows with a repeatable local benchmark harness.

## Tech Stack

- Next.js 16 App Router
- React 19
- TypeScript
- Tailwind CSS v4
- PostgreSQL
- pgvector
- Ollama

Current runtime defaults:

- `qwen2.5:3b` for triage and answer generation
- `nomic-embed-text` for document embeddings
- `keep_alive=30m` for Ollama requests
- SSE status events are hidden from the RAG UI

## Repository Layout

```text
src/
  app/
    page.tsx                  Home page / product overview
    layout.tsx                Root layout and metadata
    globals.css                Global styles and theme tokens
    global-error.tsx           Global error boundary
    api/
      chat/route.ts            RAG chat API
      documents/route.ts       Document list + upload API
      documents/[id]/route.ts  Document detail + delete API
      tickets/route.ts         Incident triage list + create API
      tickets/[id]/route.ts     Incident delete API
    rag/
      page.tsx                 RAG page shell
      RagClient.tsx            RAG UI and client logic
    triage/
      page.tsx                 Triage page shell
      TriageClient.tsx         Triage UI and client logic
      TriageDashboard.tsx      Dashboard and incident details
  lib/
    chat-stream.ts             SSE stream parser for Ollama chat responses
    db.ts                      PostgreSQL pool and helpers
    input.ts                   Sanitization and validation helpers
    normalization.ts           Text normalization helpers
    ollama.ts                  Ollama request helpers
    rate-limit.ts              API rate limiting logic
    ticket-schema.ts           Triage schema definitions
    ticket-types.ts            Shared ticket types and helpers
    triage-categories.ts       The 24 mining incident categories
    triage-result.ts           Builds the saved ticket from model output, or from keyword rules when the model fails
    triage-schema.ts           Triage response schema
migrations/
  20260609_00_create_base_tables.sql
  20260609_add_api_rate_limits.sql
  20260609_add_pgvector.sql
  20261209_switch_embedding_index_to_hnsw.sql
  20261210_add_document_chunks.sql
scripts/
  run-ai-benchmarks.mjs        Correctness benchmark against a live app
  run-load-test.mjs            Concurrency load test against a live app
```

## Features

### Incident triage

- Paste a raw incident report.
- The app asks Ollama to classify the report and extract structured fields.
- Results are saved to PostgreSQL.
- The dashboard supports filtering, search, row actions, and incident detail viewing.

### Retrieval-augmented knowledge base

- Upload `.txt` or `.pdf` documents, or paste text directly. Text is extracted from PDFs on the server with `unpdf`. Scanned PDFs with no text layer are rejected with a clear error, because there is no OCR.
- Documents are stored in PostgreSQL.
- Each document is split into passages of up to 420 characters, and each passage is embedded locally with Ollama and stored in pgvector. Questions are matched against passages, not whole documents.
- Questions are answered from indexed documents when possible.
- Responses include citations and a source viewer for the cited document.
- If no relevant context is found, the assistant clearly says so.

### Chat workflow improvements

- The chat transcript scrolls inside the card instead of stretching the page.
- Chat history auto-saves in the browser as you continue the conversation.
- Restoring a saved chat resumes it as the active thread, so you can keep chatting without storing it again.
- You can start a new chat without losing the existing stored transcript.
- Internal SSE status events are hidden from the UI.

## Prerequisites

- Node.js 18.18+ or 20+
- PostgreSQL 14+
- Ollama installed locally
- The `psql` CLI if you want to run the SQL migrations manually

## Local Setup

### 1. Clone the repository

```bash
git clone https://github.com/iPascal619/Minetech-LLM-and-Traige-support.git
cd Minetech-LLM-and-Traige-support
```

### 2. Install dependencies

```bash
npm install
```

On Windows PowerShell, use `npm.cmd` if your shell does not resolve `npm` directly.

### 3. Install Ollama models

Install Ollama from https://ollama.com/download, then pull the two models used by the app:

```bash
ollama pull qwen2.5:3b
ollama pull nomic-embed-text
```

The app uses:

- `qwen2.5:3b` for triage and answer generation
- `nomic-embed-text` for document embeddings

Ollama runs on `http://localhost:11434` by default.

### 4. Create the database

Create the database and apply the migrations:

```bash
psql -U postgres -W
```

Then in `psql`:

```sql
CREATE DATABASE minetech;
\c minetech
\i migrations/20260609_00_create_base_tables.sql
\i migrations/20260609_add_api_rate_limits.sql
\i migrations/20260609_add_pgvector.sql
\i migrations/20261209_switch_embedding_index_to_hnsw.sql
\i migrations/20261210_add_document_chunks.sql
```

Run them in this order. Each migration is safe to re-run.

### 5. Configure environment variables

Copy the example file:

```bash
cp .env.example .env.local
```

Then review `.env.local`:

```env
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/minetech
OLLAMA_BASE_URL=http://localhost:11434
OLLAMA_MODEL=qwen2.5:3b
OLLAMA_EMBEDDING_MODEL=nomic-embed-text
OLLAMA_KEEP_ALIVE=30m
```

Use your own database credentials in `.env.local`. The app reads these values from `src/lib/db.ts` and `src/lib/ollama.ts`, and has no built-in database credentials: without `DATABASE_URL`, database requests fail with a message pointing here.

### 6. Start the app

```bash
npm run dev
```

Open `http://localhost:3000`.

## Available Scripts

- `npm run dev` - Start the Next.js development server.
- `npm run build` - Build the production app.
- `npm run start` - Start the production server.
- `npm run lint` - Run ESLint.
- `npm test` - Run the Jest test suite.
- `npm run benchmark:ai` - Run the local triage and RAG benchmark harness against a live app.
- `npm run loadtest:ai` - Measure latency and throughput of triage and RAG under concurrent users against a live app.

### Load testing

`npm run loadtest:ai` sends concurrent requests to a running app (default `http://localhost:3000`) at increasing concurrency levels (default 1, 2, 4, 8) and reports, per level:

- how many requests the model actually answered (fallbacks, timeouts and errors are counted separately)
- p50 / p95 / max latency of answered requests, and time to first token for chat
- answered requests per minute

It stops escalating once more than half the requests at a level fail, deletes the tickets and documents it creates, and writes a JSON report to `benchmarks/results/` that records the hardware and whether Ollama ran the model on CPU or GPU.

```bash
npm run loadtest:ai -- --scenario=chat --levels=1,2,4 --requests-per-user=5
npm run loadtest:ai -- --help
```

To get past the per-IP rate limits, each request sends a unique `X-Forwarded-For` address from the 198.18.0.0/15 benchmarking range. The results only describe the machine, model and test inputs used in that run.

## API Routes

### Triage

- `GET /api/tickets` - List triaged incidents.
- `POST /api/tickets` - Submit raw incident text for structured triage.
- `DELETE /api/tickets/[id]` - Delete a triaged incident.

### Knowledge base

- `GET /api/documents` - List indexed documents.
- `POST /api/documents` - Upload a document or paste text content.
- `GET /api/documents/[id]` - Fetch a document for citation/source viewing.
- `DELETE /api/documents/[id]` - Delete a document.
- `POST /api/chat` - Stream a RAG answer using Server-Sent Events.

## Data Flow Overview

### Triage flow

1. A user pastes a raw incident report.
2. The server sends the text to Ollama with a structured prompt.
3. The model returns a triage payload.
4. The app normalizes the response and falls back when the model output is incomplete.
5. The incident is saved in PostgreSQL.
6. The dashboard displays the new record.

### RAG flow

1. A user uploads a document or pastes report text.
2. The content is stored in PostgreSQL.
3. The content is split into passages, and Ollama embeds each passage with `nomic-embed-text`.
4. The passage embeddings are saved into pgvector (`document_chunks`).
5. A question is submitted to `/api/chat`.
6. The app finds the passages closest to the question (cosine similarity of at least 0.6), falls back to keyword search if none qualify, and streams an answer grounded in those passages.
7. Citations can be opened to inspect the source document.

## Database Notes

The project uses five database migrations:

- `20260609_00_create_base_tables.sql` creates the `tickets`, `documents` and `conversations` tables.
- `20260609_add_api_rate_limits.sql` creates the `api_rate_limits` table used by the rate limiter.
- `20260609_add_pgvector.sql` enables the `vector` extension and adds a `vector(768)` embedding column to `documents`.
- `20261209_switch_embedding_index_to_hnsw.sql` replaces the original IVFFlat index with an HNSW index. IVFFlat trains its clusters on the rows present when the index is built, so building it on an empty table gives poor recall; HNSW has no training step.
- `20261210_add_document_chunks.sql` creates the `document_chunks` table, with one embedding per passage and an HNSW index. Chunks are deleted with their document. Documents uploaded before this migration are indexed automatically the next time a question is asked. The older `documents.embedding` column is no longer used for search.

Applying all five to an empty database produces the same schema as the development database.

## Current State

The repo is currently in a working state with these behaviors implemented:

- The triage route normalizes model output, retries once with a repair prompt on invalid JSON, falls back to keyword rules if the model still fails, and stores incidents in PostgreSQL.
- The RAG route retrieves citations with vector-first search, falls back to keyword search, and hides internal status events from the UI.
- The chat page supports scrollable transcripts, automatic local chat storage, source inspection, and a new-chat flow.
- The API routes emit structured JSON logs for request-level observability.
- `npm test` and `npm run build` pass, and `npm run benchmark:ai` is available for a live end-to-end check.

## Troubleshooting

### `npm` not found on Windows PowerShell

Use `npm.cmd` instead:

```bash
npm.cmd run build
```

### `CREATE EXTENSION IF NOT EXISTS vector` fails

- Make sure PostgreSQL is running.
- Confirm you are connected to the `minetech` database.
- Ensure the `pgvector` extension is installed in your PostgreSQL instance.

### Ollama requests fail

- Verify Ollama is running on `http://localhost:11434`.
- Make sure `qwen2.5:3b` and `nomic-embed-text` are available locally.

### Citations show but do not open

- The app opens citation sources from `/api/documents/[id]`.
- If the source viewer does not open, check that the document still exists in PostgreSQL.

### RAG answers always say the content is missing

- Confirm the document has been indexed.
- Confirm the embedding was stored successfully.
- Confirm the relevant document content actually contains the query terms.

## Notes

- The app is designed to work best when PostgreSQL and Ollama are both available.
- Chat transcripts can be stored locally in the browser from the RAG page.
- This repository keeps the AI workflows on-device as much as possible.
- Architecture decisions, trade-offs and measured performance are documented in [DECISION_MEMO.md](DECISION_MEMO.md).

## Deployment

The UI can be deployed to Vercel as a standard Next.js app, but the AI features require external services:

- A reachable PostgreSQL database for `DATABASE_URL`
- A reachable Ollama endpoint for `OLLAMA_BASE_URL`
- The same models available on that Ollama host: `qwen2.5:3b` and `nomic-embed-text`

If only the frontend is deployed, the shell will load but the triage and RAG APIs will fail until the environment variables are set and the services are reachable.

For production, run the SQL migrations against the hosted database before sending traffic.

## License

This repository is licensed under the MIT License. See [LICENSE](LICENSE).
