import { MAX_CHUNK_LENGTH, chunkText } from "@/lib/chunking";

describe("chunkText", () => {
  it("returns nothing for empty content", () => {
    expect(chunkText("  \r\n ")).toEqual([]);
  });

  it("keeps short paragraphs together in one passage", () => {
    expect(chunkText("Speed limit is 30 km/h.\n\nWater carts spray every two hours.")).toEqual([
      "Speed limit is 30 km/h. Water carts spray every two hours.",
    ]);
  });

  it("starts a new passage when the next paragraph would not fit", () => {
    const first = "a".repeat(300);
    const second = "b".repeat(300);

    expect(chunkText(`${first}\n\n${second}`)).toEqual([first, second]);
  });

  it("splits a document with no blank lines on sentence boundaries", () => {
    const sentence = `${"word ".repeat(30).trim()}.`;
    const chunks = chunkText(Array.from({ length: 6 }, () => sentence).join(" "));

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((chunk) => chunk.endsWith("."))).toBe(true);
  });

  it("splits an oversized paragraph into several passages without losing text", () => {
    const chunks = chunkText(`${"x".repeat(1000)}\n\nshort tail`);

    expect(chunks.every((chunk) => chunk.length <= MAX_CHUNK_LENGTH)).toBe(true);
    expect(chunks.join("")).toBe(`${"x".repeat(1000)}short tail`);
  });
});
