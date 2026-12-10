import { describe, expect, test } from "bun:test";
import { FetchWebPageTool } from "../../../src/tools/fetch_web_page";
import { useEnv } from "../../support/env";
import { net } from "../../support/net";

const tool = new FetchWebPageTool();

describe("fetch_web_page", () => {
  test("rejects invalid URLs without making a request", async () => {
    let calls = 0;
    net.on(
      () => true,
      () => {
        calls += 1;
        return new Response("unexpected");
      },
    );

    for (const url of [
      undefined,
      42,
      "",
      "   ",
      "example.com",
      "ftp://example.com",
      "file:///etc/passwd",
      "https://",
      "https://invalid host/",
    ]) {
      expect((await tool.execute({ url })).text).toContain(
        "Error: url must be a valid HTTP or HTTPS URL",
      );
    }
    expect(calls).toBe(0);
  });

  test("does not forward credentials embedded in URLs", async () => {
    let calls = 0;
    net.on(
      () => true,
      () => {
        calls += 1;
        return new Response("unexpected");
      },
    );

    expect(
      (await tool.execute({ url: "https://user:password@example.com" })).text,
    ).toContain("URL must not contain credentials");
    expect(calls).toBe(0);
  });

  test("returns markdown and preserves encoded http and https URLs and query parameters", async () => {
    useEnv({ jinaApiKey: "" });
    const captured: Array<{
      href: string;
      accept: string | null;
      auth: string | null;
      signal: AbortSignal | null | undefined;
    }> = [];
    net.on(
      (url) => url.origin === "https://r.jina.ai",
      (req) => {
        captured.push({
          href: req.url.href,
          accept: req.headers.get("Accept"),
          auth: req.headers.get("Authorization"),
          signal: req.signal,
        });
        return new Response("# Example\n\nPage content.");
      },
    );

    for (const protocol of ["http", "https"]) {
      const url = `${protocol}://example.com/a%20page?q=a%26b&lang=en`;
      expect(await tool.execute({ url: ` ${url} ` })).toEqual({
        text: "# Example\n\nPage content.",
      });
    }

    expect(captured).toHaveLength(2);
    expect(captured[0]).toMatchObject({
      href: "https://r.jina.ai/http://example.com/a%20page?q=a%26b&lang=en",
      accept: "text/plain, text/markdown",
      auth: null,
    });
    expect(captured[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(captured[1]).toMatchObject({
      href: "https://r.jina.ai/https://example.com/a%20page?q=a%26b&lang=en",
      accept: "text/plain, text/markdown",
      auth: null,
    });
  });

  test("includes the API key when configured", async () => {
    useEnv({ jinaApiKey: "test-jina-key" });
    const authHeaders: Array<string | null> = [];
    net.on("https://r.jina.ai/https://example.com/", (req) => {
      authHeaders.push(req.headers.get("Authorization"));
      return new Response("ok");
    });

    await tool.execute({ url: "https://example.com" });
    expect(authHeaders).toEqual(["Bearer test-jina-key"]);
  });

  test("truncates only when content exceeds 16000 characters", async () => {
    const exact = "a".repeat(16000);
    const responses = [new Response(exact), new Response(`${exact}b`)];
    net.on(
      (url) => url.origin === "https://r.jina.ai",
      () => responses.shift()!,
    );

    expect((await tool.execute({ url: "https://example.com" })).text).toBe(
      exact,
    );
    expect((await tool.execute({ url: "https://example.com" })).text).toBe(
      `${exact}\n\n[Content truncated to 16000 characters.]`,
    );
  });

  test("reports non-OK HTTP responses as tool errors", async () => {
    const statuses = [401, 429, 500];
    let index = 0;
    net.on(
      (url) => url.origin === "https://r.jina.ai",
      () => new Response("Failure", { status: statuses[index++] }),
    );

    for (const status of statuses) {
      expect((await tool.execute({ url: "https://example.com" })).text).toBe(
        `Error fetching web page: Jina Reader returned HTTP ${status}`,
      );
    }
  });

  test("returns rejected fetch errors as tool results", async () => {
    const errors = [
      new Error("Network unavailable"),
      new DOMException("Request timed out", "TimeoutError"),
    ];
    let index = 0;
    net.on(
      (url) => url.origin === "https://r.jina.ai",
      () => Promise.reject(errors[index++]),
    );

    for (const error of errors) {
      expect((await tool.execute({ url: "https://example.com" })).text).toBe(
        `Error fetching web page: ${error.message}`,
      );
    }
  });
});
