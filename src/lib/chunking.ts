export const MAX_CHUNK_LENGTH = 420;

// Split a document into passages of at most MAX_CHUNK_LENGTH characters. Paragraphs are kept
// together where they fit; a document with no blank lines is split on sentence boundaries instead.
export function chunkText(content: string) {
  const normalized = content.replace(/\r/g, "").trim();

  if (!normalized) {
    return [];
  }

  const paragraphs = normalized.split(/\n{2,}/).map((part) => part.trim()).filter(Boolean);
  const segments =
    paragraphs.length > 1
      ? paragraphs
      : normalized.split(/(?<=[.!?])\s+/).map((part) => part.trim()).filter(Boolean);
  const chunks: string[] = [];

  let buffer = "";

  const flush = () => {
    const compact = buffer.trim();

    if (compact) {
      chunks.push(compact);
    }

    buffer = "";
  };

  for (const segment of segments) {
    const next = buffer ? `${buffer} ${segment}` : segment;

    if (next.length <= MAX_CHUNK_LENGTH) {
      buffer = next;
      continue;
    }

    flush();

    if (segment.length <= MAX_CHUNK_LENGTH) {
      buffer = segment;
      continue;
    }

    // A single segment longer than the limit is split into fixed-size pieces so none of it is lost.
    for (let start = 0; start < segment.length; start += MAX_CHUNK_LENGTH) {
      chunks.push(segment.slice(start, start + MAX_CHUNK_LENGTH).trim());
    }
  }

  flush();

  return chunks.filter(Boolean);
}
