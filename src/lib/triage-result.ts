import {
  cleanText,
  inferCategoryFromRawText,
  inferPriorityFromRawText,
  inferSubjectFromRawText,
  normalizeCategory,
  normalizePriority,
} from "@/lib/normalization";
import type { TicketFields } from "@/lib/ticket-types";

export type TriageResult = {
  category: string;
  priority: string;
  extracted_fields: TicketFields;
  suggested_reply: string;
};

export const DEFAULT_SUGGESTED_REPLY =
  "Thanks for reporting this. We are reviewing the issue, escalating it to the relevant team, and will follow up with the next operational steps shortly.";

function truncate(value: string, maxLength: number) {
  const compact = value.replace(/\s+/g, " ").trim();

  return compact.length <= maxLength ? compact : `${compact.slice(0, maxLength - 3).trimEnd()}...`;
}

export function fallbackTriageFields(rawText: string): TicketFields {
  const requesterMatch = rawText.match(/(?:requester|from|name)\s*[:\-]\s*([^\n,;]+)/i);
  const emailMatch = rawText.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);

  return {
    subject: truncate(inferSubjectFromRawText(rawText), 120),
    requester: truncate(requesterMatch?.[1] ?? emailMatch?.[0] ?? "Unknown reporter", 80),
    issue_summary: truncate(rawText, 240) || "No incident summary provided.",
  };
}

/**
 * Builds the ticket to save for an incident report.
 *
 * `parsed` is the model's schema-valid output, or null when the model failed (invalid JSON after the
 * repair retry, a timeout, or Ollama being unavailable). In the null case nothing comes from the model:
 * category, priority and subject are derived from the raw text with deterministic keyword rules.
 */
export function buildTriageResult(rawText: string, parsed: Record<string, unknown> | null): TriageResult {
  const fallback = fallbackTriageFields(rawText);

  if (!parsed) {
    return {
      category: inferCategoryFromRawText(rawText),
      priority: inferPriorityFromRawText(rawText),
      extracted_fields: fallback,
      suggested_reply: DEFAULT_SUGGESTED_REPLY,
    };
  }

  const extractedFields =
    parsed.extracted_fields && typeof parsed.extracted_fields === "object" && !Array.isArray(parsed.extracted_fields)
      ? (parsed.extracted_fields as Record<string, unknown>)
      : {};

  return {
    category: normalizeCategory(parsed.category),
    priority: normalizePriority(parsed.priority),
    extracted_fields: {
      subject: cleanText(extractedFields.subject, fallback.subject),
      requester: cleanText(extractedFields.requester, fallback.requester),
      issue_summary: cleanText(extractedFields.issue_summary, fallback.issue_summary),
    },
    suggested_reply: cleanText(parsed.suggested_reply, DEFAULT_SUGGESTED_REPLY),
  };
}
