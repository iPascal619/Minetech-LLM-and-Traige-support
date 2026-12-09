// Concurrency load test for the MineTech AI routes (/api/tickets triage and /api/chat RAG).
//
// Runs a closed-loop test: at each concurrency level N, N simulated users each send
// --requests-per-user requests back to back. Records latency, time to first token (chat),
// completed requests per minute, and how each request ended (model answered, fell back,
// timed out, errored). Escalates through --levels and stops early if failures exceed
// --stop-error-rate.
//
// The numbers it produces are measurements for the hardware, model and test inputs used
// in that run only. The results file records the environment so they can be cited honestly.
//
// Usage:
//   npm run loadtest:ai
//   npm run loadtest:ai -- --scenario=chat --levels=1,2,4 --requests-per-user=5
//   npm run loadtest:ai -- --help

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";

const HELP = `MineTech AI load test

Options:
  --base-url=URL             App under test (default: LOADTEST_BASE_URL, BENCHMARK_BASE_URL or http://localhost:3000)
  --ollama-url=URL           Ollama server, used only to record version and loaded models
                             (default: OLLAMA_BASE_URL or http://localhost:11434)
  --scenario=NAME            triage | chat | both (default: both)
  --levels=LIST              Comma-separated concurrency levels (default: 1,2,4,8)
  --requests-per-user=N      Requests each simulated user sends per level (default: 3)
  --stop-error-rate=R        Stop escalating when this fraction of requests fail (default: 0.5; 1 = never stop)
  --out=DIR                  Where to write the JSON results (default: benchmarks/results)
  --help                     Show this message

Requires the app, PostgreSQL and Ollama to be running. Test tickets and documents are deleted afterwards.`;

// The triage route can take two model calls of up to 180 s each; the chat route gives up on generation after 60 s.
const TRIAGE_CLIENT_TIMEOUT_MS = 420_000;
const CHAT_CLIENT_TIMEOUT_MS = 150_000;

const CHAT_QUESTIONS = [
  "What should the crew do after a roof fall at Shaft Z9?",
  "Who must be notified after a roof fall at Shaft Z9?",
  "What is the procedure on Level 3 if gas readings rise above threshold?",
  "What must be checked before re-entry on Level 3 after high gas readings?",
];

function parseArgs(argv) {
  const options = {
    baseUrl: process.env.LOADTEST_BASE_URL ?? process.env.BENCHMARK_BASE_URL ?? "http://localhost:3000",
    ollamaUrl: process.env.OLLAMA_BASE_URL ?? "http://localhost:11434",
    scenario: "both",
    levels: [1, 2, 4, 8],
    requestsPerUser: 3,
    stopErrorRate: 0.5,
    outDir: path.join(process.cwd(), "benchmarks", "results"),
    help: false,
  };

  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }

    const separator = arg.indexOf("=");

    if (!arg.startsWith("--") || separator === -1) {
      throw new Error(`Unrecognised argument "${arg}". Use --help for usage.`);
    }

    const key = arg.slice(2, separator);
    const value = arg.slice(separator + 1);

    switch (key) {
      case "base-url":
        options.baseUrl = value;
        break;
      case "ollama-url":
        options.ollamaUrl = value;
        break;
      case "scenario":
        if (!["triage", "chat", "both"].includes(value)) {
          throw new Error(`--scenario must be triage, chat or both (got "${value}").`);
        }
        options.scenario = value;
        break;
      case "levels": {
        const levels = value.split(",").map((entry) => Number.parseInt(entry.trim(), 10));

        if (levels.length === 0 || levels.some((level) => !Number.isInteger(level) || level < 1)) {
          throw new Error(`--levels must be a comma-separated list of positive integers (got "${value}").`);
        }
        options.levels = levels;
        break;
      }
      case "requests-per-user": {
        const count = Number.parseInt(value, 10);

        if (!Number.isInteger(count) || count < 1) {
          throw new Error(`--requests-per-user must be a positive integer (got "${value}").`);
        }
        options.requestsPerUser = count;
        break;
      }
      case "stop-error-rate": {
        const rate = Number.parseFloat(value);

        if (!Number.isFinite(rate) || rate <= 0 || rate > 1) {
          throw new Error(`--stop-error-rate must be greater than 0 and at most 1 (got "${value}").`);
        }
        options.stopErrorRate = rate;
        break;
      }
      case "out":
        options.outDir = path.resolve(value);
        break;
      default:
        throw new Error(`Unknown option "--${key}". Use --help for usage.`);
    }
  }

  options.baseUrl = options.baseUrl.replace(/\/$/, "");
  options.ollamaUrl = options.ollamaUrl.replace(/\/$/, "");

  return options;
}

// The app rate-limits per client IP (taken from X-Forwarded-For). A load test from one machine would
// hit those limits long before the model saturates, so each request gets its own address from
// 198.18.0.0/15, the range reserved for benchmark testing (RFC 2544).
let clientCounter = 0;

function nextClientIp() {
  clientCounter += 1;
  const third = Math.floor(clientCounter / 256) % 256;
  const fourth = clientCounter % 256;

  return `198.18.${third}.${fourth}`;
}

function requestHeaders(json = true) {
  return {
    ...(json ? { "Content-Type": "application/json" } : {}),
    "X-Forwarded-For": nextClientIp(),
  };
}

async function loadJson(filePath) {
  return JSON.parse(await fs.readFile(filePath, "utf8"));
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function isTimeout(error) {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

// ---------------------------------------------------------------- statistics

function percentile(sortedValues, p) {
  if (sortedValues.length === 0) {
    return null;
  }

  const rank = Math.ceil((p / 100) * sortedValues.length);

  return sortedValues[Math.min(Math.max(rank, 1), sortedValues.length) - 1];
}

function describe(values) {
  const sorted = values.filter((value) => typeof value === "number" && Number.isFinite(value)).sort((a, b) => a - b);

  if (sorted.length === 0) {
    return null;
  }

  return {
    samples: sorted.length,
    p50Ms: Math.round(percentile(sorted, 50)),
    p95Ms: Math.round(percentile(sorted, 95)),
    maxMs: Math.round(sorted[sorted.length - 1]),
    meanMs: Math.round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
  };
}

function countBy(items, keyOf) {
  const counts = {};

  for (const item of items) {
    const key = keyOf(item);
    counts[key] = (counts[key] ?? 0) + 1;
  }

  return counts;
}

function summarizeLevel(scenario, concurrency, requestsPerUser, { results, wallMs }) {
  const answered = results.filter((result) => result.ok);
  const failed = results.length - answered.length;

  return {
    scenario,
    concurrency,
    requestsPerUser,
    requests: results.length,
    answered: answered.length,
    failed,
    failureRate: results.length === 0 ? 0 : failed / results.length,
    wallMs: Math.round(wallMs),
    answeredPerMinute: wallMs > 0 ? Number(((answered.length / wallMs) * 60_000).toFixed(2)) : 0,
    latency: describe(answered.map((result) => result.latencyMs)),
    firstToken: scenario === "chat" ? describe(answered.map((result) => result.firstTokenMs)) : undefined,
    outcomes: countBy(results, (result) => result.outcome),
    errors: results.filter((result) => result.error).slice(0, 5).map((result) => result.error),
  };
}

// ---------------------------------------------------------------- cleanup tracking

const createdTicketIds = new Set();
const seededDocumentIds = new Set();

async function deleteResource(baseUrl, kind, id) {
  try {
    const response = await fetch(`${baseUrl}/api/${kind}/${id}`, {
      method: "DELETE",
      headers: requestHeaders(false),
      signal: AbortSignal.timeout(30_000),
    });

    await response.text().catch(() => "");

    return response.ok || response.status === 404;
  } catch {
    return false;
  }
}

async function cleanupTickets(baseUrl) {
  const ids = [...createdTicketIds];
  const failures = [];

  for (const id of ids) {
    if (await deleteResource(baseUrl, "tickets", id)) {
      createdTicketIds.delete(id);
    } else {
      failures.push(id);
    }
  }

  if (failures.length > 0) {
    console.warn(`  Could not delete ${failures.length} test ticket(s): ${failures.join(", ")}`);
  }
}

async function cleanupDocuments(baseUrl) {
  for (const id of [...seededDocumentIds]) {
    if (await deleteResource(baseUrl, "documents", id)) {
      seededDocumentIds.delete(id);
    } else {
      console.warn(`  Could not delete test document ${id}.`);
    }
  }
}

// ---------------------------------------------------------------- triage

async function runTriageRequest(baseUrl, rawText) {
  const started = performance.now();
  const record = { ok: false, outcome: "", status: null, latencyMs: null };

  try {
    const response = await fetch(`${baseUrl}/api/tickets`, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ rawText }),
      signal: AbortSignal.timeout(TRIAGE_CLIENT_TIMEOUT_MS),
    });
    const data = await response.json().catch(() => null);

    record.latencyMs = performance.now() - started;
    record.status = response.status;

    if (data?.ticket?.id) {
      createdTicketIds.add(data.ticket.id);
    }

    if (!response.ok) {
      record.outcome = response.status === 429 ? "rate_limited" : "http_error";
      record.error = `HTTP ${response.status}: ${data?.error ?? "no error message"}`;
      return record;
    }

    // The route still returns 201 when the model fails: it saves a ticket built from fallback values
    // and reports why in `warnings`. Those are not model answers, so they count as failures here.
    const warnings = Array.isArray(data?.warnings) ? data.warnings.map(String) : [];
    const fallbackWarning = warnings.find((warning) => /fallback|unavailable/i.test(warning));

    if (fallbackWarning) {
      record.outcome = "model_fallback";
      record.error = fallbackWarning;
    } else if (warnings.some((warning) => /retry/i.test(warning))) {
      record.ok = true;
      record.outcome = "answered_after_retry";
    } else {
      record.ok = true;
      record.outcome = "answered";
    }
  } catch (error) {
    record.latencyMs = performance.now() - started;
    record.outcome = isTimeout(error) ? "client_timeout" : "network_error";
    record.error = errorMessage(error);
  }

  return record;
}

// ---------------------------------------------------------------- chat

async function readSse(body, onEvent) {
  const decoder = new TextDecoder();
  let buffer = "";

  const dispatch = (block) => {
    let event = "message";
    const dataLines = [];

    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) {
        event = line.slice(6).trim() || "message";
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^\s/, ""));
      }
    }

    if (dataLines.length === 0) {
      return;
    }

    let data = null;

    try {
      data = JSON.parse(dataLines.join("\n"));
    } catch {
      data = null;
    }

    onEvent(event, data);
  };

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r/g, "");

    let boundary = buffer.indexOf("\n\n");

    while (boundary !== -1) {
      dispatch(buffer.slice(0, boundary));
      buffer = buffer.slice(boundary + 2);
      boundary = buffer.indexOf("\n\n");
    }
  }

  buffer += decoder.decode().replace(/\r/g, "");

  if (buffer.trim()) {
    dispatch(buffer);
  }
}

async function runChatRequest(baseUrl, question) {
  const started = performance.now();
  const record = { ok: false, outcome: "", status: null, latencyMs: null, firstTokenMs: null };

  try {
    const response = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify({ question }),
      signal: AbortSignal.timeout(CHAT_CLIENT_TIMEOUT_MS),
    });

    record.status = response.status;

    if (!response.ok || !response.body) {
      const text = await response.text().catch(() => "");

      record.latencyMs = performance.now() - started;
      record.outcome = response.status === 429 ? "rate_limited" : "http_error";
      record.error = `HTTP ${response.status}: ${text.slice(0, 200)}`;
      return record;
    }

    let done = null;
    let streamError = null;
    let generationError = null;

    await readSse(response.body, (event, data) => {
      if (event === "delta" && record.firstTokenMs === null) {
        record.firstTokenMs = performance.now() - started;
      } else if (event === "status" && data?.stage === "generation_failed") {
        generationError = data?.error ?? "generation failed";
      } else if (event === "error") {
        streamError = data?.error ?? "stream error";
      } else if (event === "done") {
        done = data;
      }
    });

    record.latencyMs = performance.now() - started;

    // As with triage, the route still finishes the stream when generation fails (it sends a fixed
    // fallback answer), so the stream's own status events decide whether the model actually answered.
    if (streamError) {
      record.outcome = "stream_error";
      record.error = String(streamError);
    } else if (!done) {
      record.outcome = "incomplete_stream";
      record.error = "Stream ended without a done event.";
    } else if (generationError) {
      record.outcome = "generation_failed";
      record.error = String(generationError);
    } else if (done.grounded !== true) {
      record.outcome = "not_grounded";
      record.error = "Retrieval found no context for a question the test documents answer.";
    } else {
      record.ok = true;
      record.outcome = "answered";
    }
  } catch (error) {
    record.latencyMs = performance.now() - started;
    record.outcome = isTimeout(error) ? "client_timeout" : "network_error";
    record.error = errorMessage(error);
  }

  return record;
}

async function seedChatDocuments(baseUrl, documents) {
  let embeddingsStored = 0;

  for (const document of documents) {
    const response = await fetch(`${baseUrl}/api/documents`, {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify(document),
      signal: AbortSignal.timeout(120_000),
    });
    const data = await response.json().catch(() => null);

    if (!response.ok || !data?.document?.id) {
      throw new Error(`Could not seed test document ${document.filename}: HTTP ${response.status} ${data?.error ?? ""}`);
    }

    seededDocumentIds.add(data.document.id);

    if (data.embeddingStored) {
      embeddingsStored += 1;
    }
  }

  return embeddingsStored;
}

// ---------------------------------------------------------------- runner

async function runLevel(concurrency, requestsPerUser, makeRequest) {
  const results = [];
  const started = performance.now();

  await Promise.all(
    Array.from({ length: concurrency }, async (_, userIndex) => {
      for (let requestIndex = 0; requestIndex < requestsPerUser; requestIndex += 1) {
        results.push(await makeRequest(userIndex * requestsPerUser + requestIndex));
      }
    }),
  );

  return { results, wallMs: performance.now() - started };
}

function seconds(ms) {
  return ms == null ? "-" : (ms / 1000).toFixed(1);
}

function printLevel(summary) {
  const latency = summary.latency;
  const parts = [
    `  ${summary.concurrency} concurrent:`,
    `${summary.answered}/${summary.requests} answered`,
    `p50 ${seconds(latency?.p50Ms)}s`,
    `p95 ${seconds(latency?.p95Ms)}s`,
    `max ${seconds(latency?.maxMs)}s`,
  ];

  if (summary.scenario === "chat") {
    parts.push(`first token p50 ${seconds(summary.firstToken?.p50Ms)}s`);
  }

  parts.push(`${summary.answeredPerMinute} answered/min`);
  console.log(parts.join("  "));

  const nonAnswered = Object.entries(summary.outcomes).filter(([outcome]) => !outcome.startsWith("answered"));

  if (summary.outcomes.answered_after_retry) {
    console.log(`    answered only after a repair retry: ${summary.outcomes.answered_after_retry}`);
  }

  if (nonAnswered.length > 0) {
    console.log(`    not answered: ${nonAnswered.map(([outcome, count]) => `${outcome} x${count}`).join(", ")}`);
  }

  if (summary.errors.length > 0) {
    console.log(`    first error: ${summary.errors[0]}`);
  }
}

async function runScenario({ name, options, makeRequest, warmup, afterLevel }) {
  console.log(`\n${name === "triage" ? "Triage (/api/tickets)" : "Chat (/api/chat)"}`);

  const warmupResult = await warmup();
  console.log(
    `  warm-up request: ${warmupResult.outcome} in ${seconds(warmupResult.latencyMs)}s (excluded from results; may include model load time)`,
  );

  if (afterLevel) {
    await afterLevel();
  }

  const levels = [];

  for (const concurrency of options.levels) {
    const run = await runLevel(concurrency, options.requestsPerUser, makeRequest);
    const summary = summarizeLevel(name, concurrency, options.requestsPerUser, run);

    levels.push(summary);
    printLevel(summary);

    if (afterLevel) {
      await afterLevel();
    }

    if (summary.failureRate > options.stopErrorRate) {
      console.log(
        `  Stopping: ${Math.round(summary.failureRate * 100)}% of requests were not answered at ${concurrency} concurrent (limit ${Math.round(options.stopErrorRate * 100)}%).`,
      );
      break;
    }
  }

  return {
    warmup: { outcome: warmupResult.outcome, latencyMs: warmupResult.latencyMs == null ? null : Math.round(warmupResult.latencyMs) },
    levels,
  };
}

async function describeOllama(ollamaUrl) {
  const fetchJson = async (route) => {
    const response = await fetch(`${ollamaUrl}${route}`, { signal: AbortSignal.timeout(5_000) });

    return response.ok ? response.json() : null;
  };

  try {
    const [version, running] = await Promise.all([fetchJson("/api/version"), fetchJson("/api/ps")]);
    const models = Array.isArray(running?.models) ? running.models : [];

    return {
      url: ollamaUrl,
      version: version?.version ?? null,
      loadedModels: models.map((model) => ({
        name: model.name,
        sizeBytes: model.size ?? null,
        // size_vram > 0 means at least part of the model is on a GPU; 0 means CPU only.
        vramBytes: model.size_vram ?? null,
        processor: !model.size_vram ? "cpu" : model.size_vram >= model.size ? "gpu" : "cpu+gpu",
      })),
    };
  } catch (error) {
    return { url: ollamaUrl, error: `Could not reach Ollama: ${errorMessage(error)}` };
  }
}

async function preflight(baseUrl) {
  try {
    const response = await fetch(`${baseUrl}/api/documents`, {
      headers: requestHeaders(false),
      signal: AbortSignal.timeout(15_000),
    });
    const data = await response.json().catch(() => null);

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${data?.error ?? "no error message"}`);
    }
  } catch (error) {
    throw new Error(
      `The app at ${baseUrl} is not ready (${errorMessage(error)}). Start it with "npm run dev" or "npm run start" and make sure PostgreSQL is running.`,
    );
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));

  if (options.help) {
    console.log(HELP);
    return;
  }

  const rootDir = process.cwd();
  const triageCases = await loadJson(path.join(rootDir, "benchmarks", "triage-bench.json"));
  const ragBench = await loadJson(path.join(rootDir, "benchmarks", "rag-bench.json"));
  const startedAt = new Date();

  console.log(`Load testing ${options.baseUrl}`);
  console.log(
    `Scenario: ${options.scenario}  Levels: ${options.levels.join(", ")}  Requests per user: ${options.requestsPerUser}`,
  );

  await preflight(options.baseUrl);

  let interrupted = false;

  process.once("SIGINT", async () => {
    interrupted = true;
    console.log("\nInterrupted. Deleting test data...");
    await cleanupTickets(options.baseUrl);
    await cleanupDocuments(options.baseUrl);
    process.exit(130);
  });

  const scenarios = {};

  try {
    if (options.scenario === "triage" || options.scenario === "both") {
      const texts = triageCases.map((testCase) => testCase.rawText);

      scenarios.triage = await runScenario({
        name: "triage",
        options,
        warmup: () => runTriageRequest(options.baseUrl, texts[0]),
        makeRequest: (index) => runTriageRequest(options.baseUrl, texts[index % texts.length]),
        afterLevel: () => cleanupTickets(options.baseUrl),
      });
    }

    if (options.scenario === "chat" || options.scenario === "both") {
      const embeddingsStored = await seedChatDocuments(options.baseUrl, ragBench.documents);

      if (embeddingsStored < ragBench.documents.length) {
        console.warn(
          `\nWarning: only ${embeddingsStored} of ${ragBench.documents.length} test documents got embeddings, so chat retrieval will use the keyword fallback.`,
        );
      }

      scenarios.chat = await runScenario({
        name: "chat",
        options,
        warmup: () => runChatRequest(options.baseUrl, CHAT_QUESTIONS[0]),
        makeRequest: (index) => runChatRequest(options.baseUrl, CHAT_QUESTIONS[index % CHAT_QUESTIONS.length]),
      });
      scenarios.chat.embeddingsStored = embeddingsStored;
    }
  } finally {
    if (!interrupted) {
      await cleanupTickets(options.baseUrl);
      await cleanupDocuments(options.baseUrl);
    }
  }

  const isLocalServer = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(options.baseUrl);
  const report = {
    kind: "minetech-ai-load-test",
    note:
      "Measured results for the hardware, model and inputs recorded here only. Latency figures cover requests the model actually answered; fallbacks, timeouts and errors are counted separately under outcomes.",
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    settings: {
      baseUrl: options.baseUrl,
      scenario: options.scenario,
      levels: options.levels,
      requestsPerUser: options.requestsPerUser,
      stopErrorRate: options.stopErrorRate,
      rateLimitsBypassed: "each request sent a unique X-Forwarded-For address from 198.18.0.0/15",
      testInputs: {
        triage: `${triageCases.length} incident reports from benchmarks/triage-bench.json`,
        chat: `${CHAT_QUESTIONS.length} questions over ${ragBench.documents.length} short documents from benchmarks/rag-bench.json`,
      },
    },
    environment: {
      node: process.version,
      testMachine: {
        platform: `${os.type()} ${os.release()} (${os.arch()})`,
        cpu: os.cpus()[0]?.model?.trim() ?? "unknown",
        logicalCores: os.cpus().length,
        memoryGb: Number((os.totalmem() / 1024 ** 3).toFixed(1)),
        isAlsoTheAppServer: isLocalServer,
      },
      ollama: await describeOllama(options.ollamaUrl),
    },
    scenarios,
  };

  await fs.mkdir(options.outDir, { recursive: true });

  const outPath = path.join(options.outDir, `loadtest-${startedAt.toISOString().replace(/[:.]/g, "-")}.json`);

  await fs.writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");

  const processors = report.environment.ollama.loadedModels?.map((model) => `${model.name} on ${model.processor}`) ?? [];

  console.log(`\nOllama: ${processors.length > 0 ? processors.join(", ") : report.environment.ollama.error ?? "no models loaded"}`);
  console.log(`Results written to ${outPath}`);

  const smallSamples = Object.values(scenarios)
    .flatMap((scenario) => scenario.levels)
    .some((level) => (level.latency?.samples ?? 0) < 20);

  if (smallSamples) {
    console.log(
      "Note: with fewer than 20 answered requests at a level, p95 is effectively the slowest request. Raise --requests-per-user for steadier percentiles.",
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
