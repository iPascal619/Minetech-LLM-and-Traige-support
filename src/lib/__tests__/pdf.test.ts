import { isPdf, normalizePdfText } from "@/lib/pdf";

const bytes = (text: string) => new TextEncoder().encode(text);

describe("isPdf", () => {
  it("recognises the PDF signature", () => {
    expect(isPdf(bytes("%PDF-1.7\n..."))).toBe(true);
  });

  it("rejects plain text and short input", () => {
    expect(isPdf(bytes("Shaft B2 haul road SOP"))).toBe(false);
    expect(isPdf(bytes("%PD"))).toBe(false);
  });
});

describe("normalizePdfText", () => {
  it("joins lines broken mid-sentence and collapses spaces", () => {
    expect(normalizePdfText(["The operator must   stop in a\nsafe bay and radio the\nshift supervisor."])).toBe(
      "The operator must stop in a safe bay and radio the shift supervisor.",
    );
  });

  it("rejoins words hyphenated across a line break", () => {
    expect(normalizePdfText(["Check the dewater-\ning pump."])).toBe("Check the dewatering pump.");
  });

  it("keeps headings, list items and paragraph breaks", () => {
    expect(normalizePdfText(["Alarm levels:\n- 0.5% warning\n- 1.0% trigger\n\n\n\nNext section"])).toBe(
      "Alarm levels:\n- 0.5% warning\n- 1.0% trigger\n\nNext section",
    );
  });

  it("separates pages and drops empty ones", () => {
    expect(normalizePdfText(["Page one.", "   ", "Page two."])).toBe("Page one.\n\nPage two.");
  });

  it("returns an empty string for a PDF with no text layer", () => {
    expect(normalizePdfText(["", "  \n "])).toBe("");
  });
});
