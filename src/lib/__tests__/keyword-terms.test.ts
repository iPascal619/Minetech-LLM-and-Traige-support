import { MAX_KEYWORD_TERMS, keywordTerms } from "@/lib/keyword-terms";

describe("keywordTerms", () => {
  it("drops filler words so off-topic questions keep only their topic", () => {
    expect(keywordTerms("What is the cafeteria menu for next week?")).toEqual([
      "cafeteria",
      "menu",
      "next",
      "week",
    ]);
  });

  it("keeps short equipment and site IDs that contain a digit", () => {
    expect(keywordTerms("Is pump Z9 down at Shaft B2?")).toEqual([
      "pump",
      "z9",
      "down",
      "shaft",
      "b2",
    ]);
  });

  it("drops short words without a digit", () => {
    expect(keywordTerms("go up to ok")).toEqual([]);
  });

  it("removes duplicates regardless of case", () => {
    expect(keywordTerms("Brake brake BRAKE failure")).toEqual(["brake", "failure"]);
  });

  it("caps the number of terms", () => {
    const question = "alpha bravo charlie delta echo foxtrot golf hotel india juliet";

    expect(keywordTerms(question)).toHaveLength(MAX_KEYWORD_TERMS);
  });

  it("returns nothing for a question made only of filler words", () => {
    expect(keywordTerms("What should we do if it is?")).toEqual([]);
  });
});
