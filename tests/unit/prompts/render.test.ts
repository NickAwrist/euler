import { describe, expect, test } from "bun:test";
import { renderSystemPrompt } from "../../../src/prompts/render";

describe("system prompt rendering", () => {
  test("includes the current date without a cache-busting time unless disabled", () => {
    const now = new Date(2026, 7, 27, 14, 35);

    const withName = renderSystemPrompt("{{PERSONALIZATION}}", {
      personalization: { name: "Nick", now },
    });
    expect(withName).toContain("Current date: Thursday, August 27, 2026");
    expect(withName).not.toContain("2:35");
    expect(withName).not.toContain("date and time");

    const defaultOnly = renderSystemPrompt("{{PERSONALIZATION}}", {
      personalization: { now },
    });
    expect(defaultOnly).toContain("--- User personalization ---");
    expect(defaultOnly).toContain("Current date: Thursday, August 27, 2026");

    const disabled = renderSystemPrompt("{{PERSONALIZATION}}", {
      personalization: { name: "Nick", includeCurrentDate: false, now },
    });
    expect(disabled).toContain("User name: Nick");
    expect(disabled).not.toContain("Current date");
  });

  test("collapses surrounding blank lines when a personalization token resolves empty", () => {
    const prompt = renderSystemPrompt(
      "Before\n\n{{PERSONALIZATION}}\n\nAfter",
      { personalization: { includeCurrentDate: false } },
    );
    expect(prompt).toBe("Before\n\nAfter");
  });
});
