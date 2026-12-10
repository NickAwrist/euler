import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { searchBrave } from "../../src/brave/client";
import { setBraveSearchApiKey } from "../../src/db";
import { net } from "../support/net";

const BRAVE_SEARCH_PREFIX = "https://api.search.brave.com/res/v1/web/search";

beforeEach(() => setBraveSearchApiKey("brave-test-key"));

function queueResponses(...responses: Response[]) {
  const requests: Array<{ url: URL; headers: Headers }> = [];
  const remaining = [...responses];
  net.on(
    (url) => url.href.startsWith(BRAVE_SEARCH_PREFIX),
    (req) => {
      requests.push({ url: req.url, headers: req.headers });
      const next = remaining.shift();
      if (!next) throw new Error("Unexpected extra search request");
      return next;
    },
  );
  return requests;
}

const results = (...rows: unknown[]) =>
  Response.json({ web: { results: rows } });

describe("Brave Search", () => {
  test("returns readable text, skips malformed results, and handles empty web results", async () => {
    const requests = queueResponses(
      results(
        { title: "missing url" },
        {
          title: "<strong>Tokio</strong> &amp; Rust",
          url: "https://tokio.rs",
          description: "An <strong>async</strong> runtime",
        },
        { title: "Docs", url: "https://docs.rs/tokio" },
      ),
      Response.json({ type: "search" }),
    );

    expect(await searchBrave("tokio", 5)).toEqual([
      {
        title: "Tokio & Rust",
        url: "https://tokio.rs",
        content: "An async runtime",
      },
      {
        title: "Docs",
        url: "https://docs.rs/tokio",
        content: "No description available.",
      },
    ]);
    expect(requests[0]?.url.href).toBe(
      `${BRAVE_SEARCH_PREFIX}?q=tokio&count=5`,
    );
    expect(requests[0]?.headers.get("X-Subscription-Token")).toBe(
      "brave-test-key",
    );

    expect(await searchBrave("unmatched query", 5)).toEqual([]);
  });

  test("waits out the per-second rate limit before retrying", async () => {
    const sleep = spyOn(Bun, "sleep").mockResolvedValue(undefined);
    const requests = queueResponses(
      new Response(null, { status: 429 }),
      results({ title: "Tokio", url: "https://tokio.rs" }),
    );
    expect(await searchBrave("tokio", 5)).toHaveLength(1);
    expect(requests).toHaveLength(2);
    expect(sleep).toHaveBeenCalledWith(1000);
  });

  test("stops retrying when the rate limit persists", async () => {
    spyOn(Bun, "sleep").mockResolvedValue(undefined);
    const requests = queueResponses(
      new Response(null, { status: 429 }),
      new Response(null, { status: 429 }),
      new Response(null, { status: 429 }),
    );
    await expect(searchBrave("tokio", 5)).rejects.toThrow(
      "monthly quota may be used up",
    );
    expect(requests).toHaveLength(3);
  });

  test("reports Brave's explanation for a rejected key", async () => {
    queueResponses(
      Response.json(
        {
          type: "ErrorResponse",
          error: { detail: "The provided subscription token is invalid." },
        },
        { status: 422 },
      ),
    );
    await expect(searchBrave("tokio", 5)).rejects.toThrow(
      "HTTP 422: The provided subscription token is invalid.",
    );
  });

  test("explains a missing key without calling Brave", async () => {
    setBraveSearchApiKey("");
    const requests = queueResponses();
    await expect(searchBrave("tokio", 5)).rejects.toThrow(
      "Add one in Settings > Web Search",
    );
    expect(requests).toHaveLength(0);
  });
});
