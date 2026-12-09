import { randomUUID } from "node:crypto";

import { query } from "@/lib/db";
import { MAX_TRIAGE_TEXT_LENGTH, createSanitizedTextSchema } from "@/lib/input";
import { applyRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { generateResponse } from "@/lib/ollama";
import { ensureTicketSchema } from "@/lib/ticket-schema";
import { parseTriageOutput } from "@/lib/triage-schema";
import { MINING_TICKET_CATEGORIES } from "@/lib/triage-categories";
import { buildTriageResult } from "@/lib/triage-result";
import { serializeTicket, type TicketRow } from "@/lib/ticket-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const TRIAGE_INPUT_SCHEMA = createSanitizedTextSchema({
  allowNewlines: true,
  maxLength: MAX_TRIAGE_TEXT_LENGTH,
});

type TicketBody = {
  rawText?: unknown;
  raw_text?: unknown;
};

type TriageResponseMeta = {
  raw?: {
    model?: string;
    total_duration?: number;
    prompt_eval_count?: number;
    eval_count?: number;
  };
};

function formatDuration(rawDuration?: number) {
  if (typeof rawDuration !== "number" || !Number.isFinite(rawDuration)) {
    return null;
  }

  return Math.round(rawDuration / 1_000_000);
}

function logTriageAttempt(details: {
  stage: "success" | "retry" | "fallback" | "error";
  rawTextLength: number;
  parsed: boolean;
  warning: string | null;
  response?: TriageResponseMeta;
  errorMessage?: string;
}) {
  const model = details.response?.raw?.model ?? "unknown";
  const durationMs = formatDuration(details.response?.raw?.total_duration);

  console.info(
    JSON.stringify({
      event: "triage_request",
      stage: details.stage,
      model,
      durationMs,
      promptEvalCount: details.response?.raw?.prompt_eval_count ?? null,
      evalCount: details.response?.raw?.eval_count ?? null,
      rawTextLength: details.rawTextLength,
      parsed: details.parsed,
      warning: details.warning,
      errorMessage: details.errorMessage ?? null,
    }),
  );
}

async function classifyTicket(rawText: string) {
  const prompt = [
    "You are a mining incident triage assistant. Return only valid JSON.",
    'Schema: {"category":"...","priority":"...","extracted_fields":{"subject":"...","requester":"...","issue_summary":"..."},"suggested_reply":"..."}',
    `Categories: ${MINING_TICKET_CATEGORIES.join(", ")}.`,
    "Pick the most specific category that fits the text.",
    "Use equipment_fault for truck, conveyor, pump, drill, brake, hydraulic, leak, smoke, gearbox, motor, or breakdown.",
    "Use safety_incident for injuries, near misses, hazards, fire, evacuation, or immediate site safety concerns.",
    "Use production_delay for lost production, shutdown, or downtime caused by a site event.",
    "Priorities: low, medium, high, urgent. Use urgent for active safety risk, stopped equipment, loss of braking, smoke, or immediate operational impact.",
    "Write a short subject, a compact summary, and a practical suggested reply.",
    "Do not add markdown or extra commentary.",
    "Example: {\"category\":\"equipment_fault\",\"priority\":\"urgent\",\"extracted_fields\":{\"subject\":\"Hydraulic leak and braking loss at Shaft B2\",\"requester\":\"James Mutua\",\"issue_summary\":\"A haul truck at Shaft B2 reported a hydraulic leak and reduced braking response and was taken out of service.\"},\"suggested_reply\":\"Thanks for reporting this. We are treating it as an urgent equipment fault and escalating it to maintenance for immediate inspection of the hydraulic system and brakes.\"}",
    "Incident text:",
    rawText,
  ].join("\n\n");

  const requestTriage = async (inputPrompt: string) => {
    const response = await generateResponse(inputPrompt, {
      systemPrompt:
        "You are an operational incident triage engine. You must output JSON only and never include extra prose.",
      format: "json",
      temperature: 0.05,
      numPredict: 192,
      timeoutMs: 180_000,
    });

    return {
      response,
      parsed: parseTriageOutput(response.text),
    };
  };

  try {
    const firstAttempt = await requestTriage(prompt);

    if (firstAttempt.parsed) {
      logTriageAttempt({
        stage: "success",
        rawTextLength: rawText.length,
        parsed: true,
        warning: null,
        response: firstAttempt.response,
      });

      return {
        triage: buildTriageResult(rawText, firstAttempt.parsed),
        warning: null,
      };
    }

    const correctionPrompt =
      `You returned invalid JSON. Here is what you returned: ${firstAttempt.response.text}. ` +
      'Please return only valid JSON matching this exact schema: {"category":"...","priority":"...","extracted_fields":{"subject":"...","requester":"...","issue_summary":"..."},"suggested_reply":"..."}. Return JSON only, no explanation.';

    const retryAttempt = await requestTriage(correctionPrompt);
    const parsed = Boolean(retryAttempt.parsed);
    const warning = parsed ? "LLM output corrected on retry" : "Fallback values used";

    logTriageAttempt({
      stage: parsed ? "retry" : "fallback",
      rawTextLength: rawText.length,
      parsed,
      warning,
      response: retryAttempt.response,
    });

    return {
      triage: retryAttempt.parsed ? buildTriageResult(rawText, retryAttempt.parsed) : buildTriageResult(rawText, null),
      warning,
    };
  } catch (error) {
    logTriageAttempt({
      stage: "error",
      rawTextLength: rawText.length,
      parsed: false,
      warning: null,
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    });

    return {
      triage: buildTriageResult(rawText, null),
      warning:
        error instanceof Error
          ? `Ollama unavailable or returned an error: ${error.message}`
          : "Ollama unavailable or returned an error.",
    };
  }
}

export async function GET(request: Request) {
  const rateLimit = await applyRateLimit(request, {
    bucket: "/api/tickets",
    limit: 30,
    windowMs: 60_000,
  });

  if (!rateLimit.allowed) {
    return rateLimitResponse(rateLimit);
  }

  try {
    await ensureTicketSchema();

    const result = await query<TicketRow>(
      `SELECT id, raw_text, category, priority, status, assignee, extracted_fields, suggested_reply, created_at, updated_at
       FROM tickets
       ORDER BY created_at DESC`,
    );

    return Response.json({ tickets: result.rows.map(serializeTicket) });
  } catch (error) {
    return Response.json(
      { error: error instanceof Error ? error.message : "Failed to load operational incidents." },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  const rateLimit = await applyRateLimit(request, {
    bucket: "/api/tickets",
    limit: 10,
    windowMs: 60_000,
  });

  if (!rateLimit.allowed) {
    return rateLimitResponse(rateLimit);
  }

  await ensureTicketSchema();

  const body = (await request.json().catch(() => null)) as TicketBody | null;
  const rawTextResult = TRIAGE_INPUT_SCHEMA.safeParse(body?.rawText ?? body?.raw_text);
  const rawText = rawTextResult.success ? rawTextResult.data : "";

  if (!rawText) {
    return Response.json(
      { error: `Incident report text is required and must be ${MAX_TRIAGE_TEXT_LENGTH} characters or fewer.` },
      { status: 400 },
    );
  }

  const { triage, warning } = await classifyTicket(rawText);

  try {
    const saved = await query<TicketRow>(
      `INSERT INTO tickets (id, raw_text, category, priority, status, assignee, extracted_fields, suggested_reply, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'open', '', $5::jsonb, $6, NOW(), NOW())
       RETURNING id, raw_text, category, priority, status, assignee, extracted_fields, suggested_reply, created_at, updated_at`,
      [
        randomUUID(),
        rawText,
        triage.category,
        triage.priority,
        JSON.stringify(triage.extracted_fields),
        triage.suggested_reply,
      ],
    );

    return Response.json(
      {
        success: true,
        ticket: serializeTicket(saved.rows[0]),
        warnings: warning ? [warning] : [],
      },
      { status: 201 },
    );
  } catch (error) {
    return Response.json(
      {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to save operational incident.",
        triage,
        warnings: warning ? [warning] : [],
      },
      { status: 500 },
    );
  }
}