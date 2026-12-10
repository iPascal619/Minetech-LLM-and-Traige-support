export const MAX_KEYWORD_TERMS = 8;

// Words that carry no topic. Without this list, filler words like "what", "is" and "the"
// match almost any document, so off-topic questions came back as grounded.
const STOPWORDS = new Set([
  "a", "about", "after", "all", "also", "am", "an", "and", "any", "are", "as", "at",
  "be", "been", "before", "being", "but", "by", "can", "could", "did", "do", "does",
  "doing", "during", "each", "for", "from", "had", "has", "have", "having", "he", "her",
  "here", "him", "his", "how", "i", "if", "in", "into", "is", "it", "its", "just", "me",
  "may", "might", "must", "my", "no", "not", "of", "on", "or", "our", "out", "over",
  "please", "same", "shall", "she", "should", "so", "some", "such", "tell", "than",
  "that", "the", "their", "them", "then", "there", "these", "they", "this", "those",
  "to", "under", "up", "us", "was", "we", "were", "what", "when", "where", "which",
  "while", "who", "whom", "why", "will", "with", "would", "you", "your",
]);

function isSearchable(term: string) {
  if (STOPWORDS.has(term)) {
    return false;
  }

  // Short terms are kept only when they contain a digit, so IDs like "b2" survive.
  return term.length >= 3 || /\d/.test(term);
}

export function keywordTerms(question: string): string[] {
  const uniqueTerms: string[] = [];
  const terms = question.toLowerCase().match(/[a-z0-9]+/g) ?? [];

  for (const term of terms) {
    if (!isSearchable(term) || uniqueTerms.includes(term)) {
      continue;
    }

    uniqueTerms.push(term);

    if (uniqueTerms.length >= MAX_KEYWORD_TERMS) {
      break;
    }
  }

  return uniqueTerms;
}
