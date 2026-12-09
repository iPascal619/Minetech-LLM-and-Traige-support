import { DEFAULT_SUGGESTED_REPLY, buildTriageResult } from "@/lib/triage-result";

const HAUL_TRUCK_REPORT =
  "At 06:40 this morning at Shaft B2, the main haul truck operator reported a hydraulic leak near the rear lift assembly. The vehicle was taken out of service after the operator noticed reduced braking response and smoke from the right wheel area. Name: James Mutua";

describe("buildTriageResult when the model failed (parsed is null)", () => {
  test("derives category, priority and subject from the raw text instead of defaulting to general/medium", () => {
    const result = buildTriageResult(HAUL_TRUCK_REPORT, null);

    expect(result.category).toBe("equipment_fault");
    expect(result.priority).toBe("urgent");
    expect(result.extracted_fields.subject).toBe("Hydraulic leak and braking loss at Shaft B2");
    expect(result.extracted_fields.requester).toBe("James Mutua");
    expect(result.suggested_reply).toBe(DEFAULT_SUGGESTED_REPLY);
  });

  test("routes a power outage to power_electrical with high priority", () => {
    const result = buildTriageResult(
      "The processing plant lost power during the afternoon shift and the breaker did not reset.",
      null,
    );

    expect(result.category).toBe("power_electrical");
    expect(result.priority).toBe("high");
  });

  test("still produces a complete ticket for text that matches no rule", () => {
    const result = buildTriageResult("Please call me back about tomorrow.", null);

    expect(result.category).toBe("technical_issue");
    expect(result.priority).toBe("medium");
    expect(result.extracted_fields.requester).toBe("Unknown reporter");
    expect(result.extracted_fields.issue_summary).toBe("Please call me back about tomorrow.");
  });
});

describe("buildTriageResult when the model answered", () => {
  test("uses the model's values, normalised to the allowed categories and priorities", () => {
    const result = buildTriageResult(HAUL_TRUCK_REPORT, {
      category: "Equipment Fault",
      priority: "Critical",
      extracted_fields: {
        subject: "Haul truck hydraulic failure",
        requester: "James Mutua",
        issue_summary: "Hydraulic leak and reduced braking on haul truck at Shaft B2.",
      },
      suggested_reply: "Escalated to maintenance for immediate inspection.",
    });

    expect(result).toEqual({
      category: "equipment_fault",
      priority: "urgent",
      extracted_fields: {
        subject: "Haul truck hydraulic failure",
        requester: "James Mutua",
        issue_summary: "Hydraulic leak and reduced braking on haul truck at Shaft B2.",
      },
      suggested_reply: "Escalated to maintenance for immediate inspection.",
    });
  });

  test("fills blank fields from the raw text without overriding the model's category", () => {
    const result = buildTriageResult(HAUL_TRUCK_REPORT, {
      category: "safety_incident",
      priority: "high",
      extracted_fields: { subject: "  ", requester: "", issue_summary: "" },
      suggested_reply: "",
    });

    expect(result.category).toBe("safety_incident");
    expect(result.priority).toBe("high");
    expect(result.extracted_fields.subject).toBe("Hydraulic leak and braking loss at Shaft B2");
    expect(result.extracted_fields.requester).toBe("James Mutua");
    expect(result.suggested_reply).toBe(DEFAULT_SUGGESTED_REPLY);
  });
});
