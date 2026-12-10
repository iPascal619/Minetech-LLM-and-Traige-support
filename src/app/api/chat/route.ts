import { randomUUID } from "node:crypto";

import { MAX_CHUNK_LENGTH, chunkText } from "@/lib/chunking";
import { query, queryChunksBySimilarity, type SimilarChunkRow } from "@/lib/db";
import { indexDocumentsMissingChunks } from "@/lib/document-chunks";
import { MAX_CHAT_QUESTION_LENGTH, createSanitizedTextSchema } from "@/lib/input";
import { keywordTerms } from "@/lib/keyword-terms";
import { applyRateLimit, rateLimitResponse } from "@/lib/rate-limit";
import { generateEmbedding, generateResponseStream } from "@/lib/ollama";

export const runtime = "nodejs";

// Cosine similarity a passage needs to count as relevant. Measured on 2026-12-10 with
// nomic-embed-text over the demo documents: on-topic questions scored 0.71 to 0.86 against their
// best passage, off-topic questions 0.41 to 0.49. 0.6 sits in the gap.
const MIN_RETRIEVAL_SCORE = 0.6;
// Passages sent to the model. On the demo CPU, prompt reading dominates answer time (about 200
// tokens per 7 seconds), and in testing the answer was always in the top passage.
const MAX_CONTEXT_PASSAGES = 3;
const MIN_KEYWORD_RETRIEVAL_SCORE = 0.2;
const QUESTION_SCHEMA = createSanitizedTextSchema({ maxLength: MAX_CHAT_QUESTION_LENGTH });

type ChatBody = {
  question?: unknown;
};

type DocumentRow = {
  id: string;
  filename: string;
  content: string;
  created_at: string | Date;
};

type SimilarDocumentRow = DocumentRow & {
  similarity: number;
};

type Citation = {
  document_id: string;
  filename: string;
  excerpt: string;
  score: number;
};

type RetrievalMethod = "vector" | "keyword";

type RetrievedCitations = {
  citations: Citation[];
  retrievalMethod: RetrievalMethod;
};

type GenerationResponseMeta = {
  raw?: {
    model?: string;
    total_duration?: number;
    prompt_eval_count?: number;
    eval_count?: number;
  } | null;
};

function truncate(value: string, maxLength: number) {
  const compact = value.replace(/\s+/g, " ").trim();

  return compact.length <= maxLength ? compact : `${compact.slice(0, maxLength - 3).trimEnd()}...`;
}

function escapeLikePattern(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

function citationsFromDocuments(documents: SimilarDocumentRow[]) {
  return documents
    .flatMap((document) => {
      const similarity = Number(document.similarity);

      return chunkText(document.content).map((chunk) => ({
        document_id: document.id,
        filename: document.filename,
        excerpt: truncate(chunk, 280),
        score: similarity,
      }));
    })
    .sort((left, right) => right.score - left.score)
    .slice(0, 5);
}

function citationsFromChunks(chunks: SimilarChunkRow[]): Citation[] {
  return chunks.map((chunk) => ({
    document_id: chunk.document_id,
    filename: chunk.filename,
    excerpt: truncate(chunk.content, MAX_CHUNK_LENGTH),
    score: Number(chunk.similarity),
  }));
}

async function queryDocumentsByKeywordMatch(question: string) {
  const terms = keywordTerms(question);

  if (terms.length === 0) {
    return { rows: [] as SimilarDocumentRow[] };
  }

  const patterns = terms.map((term) => `%${escapeLikePattern(term)}%`);
  const matchClauses = patterns
    .map(
      (_, index) =>
        `(content ILIKE $${index + 1} ESCAPE '\\' OR filename ILIKE $${index + 1} ESCAPE '\\')`,
    )
    .join(" OR ");
  const scoreClauses = patterns
    .map(
      (_, index) =>
        `CASE WHEN (content ILIKE $${index + 1} ESCAPE '\\' OR filename ILIKE $${index + 1} ESCAPE '\\') THEN 1 ELSE 0 END`,
    )
    .join(" + ");

  return query<SimilarDocumentRow>(
    `SELECT id, filename, content, created_at, (${scoreClauses})::float / ${patterns.length} AS similarity
     FROM documents
     WHERE ${matchClauses}
     ORDER BY similarity DESC, created_at DESC
     LIMIT 5`,
    patterns,
  );
}

async function relevantCitations(question: string): Promise<RetrievedCitations> {
  try {
    try {
      const indexed = await indexDocumentsMissingChunks();

      if (indexed > 0) {
        console.info(`Indexed passages for ${indexed} document(s) uploaded before passage search.`);
      }
    } catch (error) {
      console.warn("Could not index passages for older documents.", error);
    }

    const { embedding: questionEmbedding } = await generateEmbedding(question, {
      model: "nomic-embed-text",
    });

    const chunks = await queryChunksBySimilarity(questionEmbedding, MIN_RETRIEVAL_SCORE, MAX_CONTEXT_PASSAGES);

    if (chunks.rows.length > 0) {
      return {
        citations: citationsFromChunks(chunks.rows),
        retrievalMethod: "vector",
      };
    }

    console.warn("Vector retrieval returned no matches, falling back to keyword retrieval.");

    const keywordDocuments = await queryDocumentsByKeywordMatch(question);
    const aboveThreshold = keywordDocuments.rows.filter(
      (document) => Number(document.similarity) >= MIN_KEYWORD_RETRIEVAL_SCORE,
    );

    if (aboveThreshold.length > 0) {
      return {
        citations: citationsFromDocuments(aboveThreshold),
        retrievalMethod: "keyword",
      };
    }

    return {
      citations: [],
      retrievalMethod: "keyword",
    };
  } catch (error) {
    console.warn("Vector retrieval failed, falling back to keyword retrieval.", error);

    try {
      const documents = await queryDocumentsByKeywordMatch(question);
      const aboveThreshold = documents.rows.filter(
        (document) => Number(document.similarity) >= MIN_KEYWORD_RETRIEVAL_SCORE,
      );

      if (aboveThreshold.length === 0) {
        return {
          citations: [],
          retrievalMethod: "keyword",
        };
      }

      return {
        citations: citationsFromDocuments(aboveThreshold),
        retrievalMethod: "keyword",
      };
    } catch {
      return {
        citations: [],
        retrievalMethod: "keyword",
      };
    }
  }
}

async function storeConversation(question: string, answer: string, citations: Citation[]) {
  try {
    await query(
      `INSERT INTO conversations (id, question, answer, citations, created_at)
       VALUES ($1, $2, $3, $4::jsonb, NOW())`,
      [randomUUID(), question, answer, JSON.stringify(citations)],
    );

    return true;
  } catch {
    return false;
  }
}

function createSseEvent(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function fallbackAnswer() {
  return "The answer is not in the knowledge base.";
}

function formatDuration(rawDuration?: number) {
  if (typeof rawDuration !== "number" || !Number.isFinite(rawDuration)) {
    return null;
  }

  return Math.round(rawDuration / 1_000_000);
}

function logRagRequest(details: {
  stage: "no_context" | "success" | "generation_failed" | "error";
  questionLength: number;
  retrievalMethod?: RetrievalMethod;
  citationsCount?: number;
  grounded?: boolean;
  notInKnowledgeBase?: boolean;
  stored?: boolean;
  response?: GenerationResponseMeta;
  elapsedMs: number;
  errorMessage?: string;
}) {
  console.info(
    JSON.stringify({
      event: "rag_request",
      stage: details.stage,
      questionLength: details.questionLength,
      retrievalMethod: details.retrievalMethod ?? null,
      citationsCount: details.citationsCount ?? null,
      grounded: details.grounded ?? null,
      notInKnowledgeBase: details.notInKnowledgeBase ?? null,
      stored: details.stored ?? null,
      model: details.response?.raw?.model ?? "unknown",
      durationMs: formatDuration(details.response?.raw?.total_duration),
      promptEvalCount: details.response?.raw?.prompt_eval_count ?? null,
      evalCount: details.response?.raw?.eval_count ?? null,
      elapsedMs: details.elapsedMs,
      errorMessage: details.errorMessage ?? null,
    }),
  );
}

export async function POST(request: Request) {
  const rateLimit = await applyRateLimit(request, {
    bucket: "/api/chat",
    limit: 12,
    windowMs: 5 * 60_000,
  });

  if (!rateLimit.allowed) {
    return rateLimitResponse(rateLimit);
  }

  const body = (await request.json().catch(() => null)) as ChatBody | null;
  const questionResult = QUESTION_SCHEMA.safeParse(body?.question);
  const question = questionResult.success ? questionResult.data : "";

  if (!question) {
    return Response.json(
      { error: `question is required and must be ${MAX_CHAT_QUESTION_LENGTH} characters or fewer.` },
      { status: 400 },
    );
  }

  const encoder = new TextEncoder();
  const requestStartedAt = Date.now();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(createSseEvent(event, data)));
      };

      try {
        send("status", { stage: "retrieving" });

        const { citations, retrievalMethod } = await relevantCitations(question);

        if (citations.length === 0) {
          const answer = fallbackAnswer();
          const stored = await storeConversation(question, answer, []);

          logRagRequest({
            stage: "no_context",
            questionLength: question.length,
            retrievalMethod,
            citationsCount: 0,
            grounded: false,
            notInKnowledgeBase: true,
            stored,
            elapsedMs: Date.now() - requestStartedAt,
          });

          send("meta", {
            citations: [],
            grounded: false,
            notInKnowledgeBase: true,
            retrieval_method: retrievalMethod,
          });
          send("delta", { chunk: answer });
          send("done", {
            success: true,
            answer,
            citations: [],
            grounded: false,
            notInKnowledgeBase: true,
            stored,
            retrieval_method: retrievalMethod,
          });
          controller.close();
          return;
        }

        send("meta", {
          citations,
          grounded: true,
          notInKnowledgeBase: false,
          retrieval_method: retrievalMethod,
        });
        send("status", { stage: "generating" });

        const context = citations
          .map(
            (citation, index) =>
              `[${index + 1}] ${citation.filename} (similarity: ${citation.score.toFixed(3)})\n${citation.excerpt}`,
          )
          .join("\n\n");
        const prompt = `Context:\n${context}\n\nQuestion: ${question}\n\nAnswer using only the context.`;

        let answer = "";
        let generationMeta: GenerationResponseMeta | null = null;

        try {
          const result = await generateResponseStream(prompt, {
            systemPrompt:
              "You are a retrieval-augmented assistant for the MineTech mining operations knowledge base. Use only the provided context and answer directly.",
            temperature: 0.2,
            timeoutMs: 60_000,
            onToken: (chunk) => {
              answer += chunk;
              send("delta", { chunk });
            },
          });

          answer = result.text || answer;
          generationMeta = result;
        } catch (error) {
          if (!answer.trim()) {
            answer = fallbackAnswer();
            send("delta", { chunk: answer });
          }

          send("status", {
            stage: "generation_failed",
            error: error instanceof Error ? error.message : "Ollama generation failed.",
          });
        }

        if (!answer.trim()) {
          answer = fallbackAnswer();
          send("delta", { chunk: answer });
        }

        const stored = await storeConversation(question, answer, citations);

        logRagRequest({
          stage: "success",
          questionLength: question.length,
          retrievalMethod,
          citationsCount: citations.length,
          grounded: true,
          notInKnowledgeBase: false,
          stored,
          response: generationMeta ?? undefined,
          elapsedMs: Date.now() - requestStartedAt,
        });

        send("done", {
          success: true,
          answer,
          citations,
          grounded: true,
          notInKnowledgeBase: false,
          stored,
          retrieval_method: retrievalMethod,
        });
        controller.close();
      } catch (error) {
        send("error", {
          error:
            error instanceof Error
              ? error.message
              : "Failed to answer the mining operations question.",
        });

        logRagRequest({
          stage: "error",
          questionLength: question.length,
          retrievalMethod: undefined,
          citationsCount: 0,
          grounded: false,
          notInKnowledgeBase: false,
          stored: false,
          elapsedMs: Date.now() - requestStartedAt,
          errorMessage: error instanceof Error ? error.message : "Failed to answer the mining operations question.",
        });
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}