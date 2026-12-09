import { query } from "@/lib/db";

// A complete pg QueryResult, so the mocked value has the same shape the real query returns.
function queryResult(rows: Record<string, unknown>[]): Awaited<ReturnType<typeof query>> {
  return { rows, rowCount: rows.length, command: "", oid: 0, fields: [] };
}

describe("applyRateLimit", () => {
  beforeEach(() => {
    jest.resetModules();
    jest.restoreAllMocks();
  });

  test("increments requests and blocks once the limit is exceeded", async () => {
    const querySpy = jest.spyOn(await import("@/lib/db"), "query");
    const { applyRateLimit, rateLimitResponse } = await import("@/lib/rate-limit");

    querySpy
      .mockResolvedValueOnce(queryResult([]))
      .mockResolvedValueOnce(queryResult([{ request_count: 1 }]))
      .mockResolvedValueOnce(queryResult([{ request_count: 2 }]));

    const request = new Request("http://localhost/api/chat", {
      method: "POST",
      headers: {
        "x-forwarded-for": "203.0.113.10",
      },
    });

    const first = await applyRateLimit(request, {
      bucket: "/api/chat",
      limit: 1,
      windowMs: 60_000,
    });

    const second = await applyRateLimit(request, {
      bucket: "/api/chat",
      limit: 1,
      windowMs: 60_000,
    });

    expect(first).toEqual(
      expect.objectContaining({
        allowed: true,
        remaining: 0,
        bucket: "/api/chat",
        clientKey: "203.0.113.10",
        requestCount: 1,
      }),
    );
    expect(second).toEqual(
      expect.objectContaining({
        allowed: false,
        remaining: 0,
        bucket: "/api/chat",
        clientKey: "203.0.113.10",
        requestCount: 2,
      }),
    );

    const response = rateLimitResponse(second);
    const body = (await response.json()) as { success?: boolean; error?: string };

    expect(response.status).toBe(429);
    expect(body).toEqual(
      expect.objectContaining({
        success: false,
        error: "Rate limit exceeded. Please try again later.",
      }),
    );
    expect(response.headers.get("Retry-After")).toBeTruthy();
    expect(response.headers.get("X-RateLimit-Limit")).toBe("1");
    expect(response.headers.get("X-RateLimit-Remaining")).toBe("0");
  });
});