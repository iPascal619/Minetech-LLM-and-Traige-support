export function isPdf(bytes: Uint8Array) {
  // Every PDF starts with the "%PDF-" signature.
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

// Text pulled from a PDF keeps the layout's line breaks and spacing. Join lines that were
// broken mid-sentence, collapse runs of spaces, and keep blank lines between paragraphs.
export function normalizePdfText(pages: string[]) {
  return pages
    .map((page) =>
      page
        .replace(/\r\n?/g, "\n")
        .replace(/[ \t\f\v]+/g, " ")
        .replace(/ *\n */g, "\n")
        .replace(/-\n(?=[a-z])/g, "")
        .replace(/([^\n.:;!?])\n(?=[a-z(])/g, "$1 ")
        .replace(/\n{3,}/g, "\n\n")
        .trim(),
    )
    .filter((page) => page.length > 0)
    .join("\n\n");
}
