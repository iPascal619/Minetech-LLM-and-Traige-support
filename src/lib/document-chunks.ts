import { randomUUID } from "node:crypto";

import { chunkText } from "@/lib/chunking";
import { query, toPgVectorLiteral } from "@/lib/db";
import { generateEmbedding } from "@/lib/ollama";

const EMBEDDING_DIMENSIONS = 768;

// Embed each passage of a document separately, so a question is compared with the passage that
// answers it rather than with an average of the whole document. All passages are embedded before
// anything is written, so a failure part-way leaves no partial set behind.
export async function indexDocumentChunks(documentId: string, content: string) {
  const chunks = chunkText(content);
  const rows: unknown[] = [];

  for (const [index, chunk] of chunks.entries()) {
    const { embedding } = await generateEmbedding(chunk, { model: "nomic-embed-text" });

    if (embedding.length !== EMBEDDING_DIMENSIONS) {
      throw new Error(`Expected ${EMBEDDING_DIMENSIONS} embedding dimensions, received ${embedding.length}.`);
    }

    rows.push(randomUUID(), documentId, index, chunk, toPgVectorLiteral(embedding));
  }

  if (chunks.length === 0) {
    return 0;
  }

  const values = chunks
    .map((_, row) => {
      const base = row * 5;
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::vector)`;
    })
    .join(", ");

  await query(
    `INSERT INTO document_chunks (id, document_id, chunk_index, content, embedding)
     VALUES ${values}
     ON CONFLICT (document_id, chunk_index) DO NOTHING`,
    rows,
  );

  return chunks.length;
}

// Documents uploaded before passages were embedded have no chunks yet. Index them on demand so
// they become searchable without a separate backfill step.
export async function indexDocumentsMissingChunks(limit = 20) {
  const { rows } = await query<{ id: string; content: string }>(
    `SELECT d.id, d.content
     FROM documents d
     WHERE NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
     ORDER BY d.created_at
     LIMIT $1`,
    [limit],
  );

  for (const row of rows) {
    await indexDocumentChunks(row.id, row.content);
  }

  return rows.length;
}
