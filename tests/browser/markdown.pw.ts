import { AttachmentService } from "../../src/gen/euler/v1/attachments_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import {
  chatSession,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

const TINY_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
    "base64",
  ),
);

test.describe("markdown rendering", { tag: "@desktop" }, () => {
  test.beforeEach(({ app }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
  });

  test("previews image links including extensionless URLs", async ({
    page,
    app,
  }) => {
    const requests: string[] = [];
    app.allowError(/status of 404/);
    await app.onHttp("https://images.example.com/**", (route) => {
      const url = route.request().url();
      requests.push(url);
      if (url.endsWith("/docs")) {
        return route.fulfill({
          contentType: "text/html",
          body: "Documentation",
        });
      }
      if (url.endsWith("/broken.png")) {
        return route.fulfill({ status: 404, body: "Missing" });
      }
      return route.fulfill({
        contentType: "image/png",
        body: Buffer.from(TINY_PNG),
      });
    });

    const content = [
      "Here are your images:",
      "Image 1: https://images.example.com/first.png?token=signed",
      "Image 2: [Second image](https://images.example.com/render?id=2)",
      "Repeated: https://images.example.com/first.png?token=signed",
      "[Documentation](https://images.example.com/docs)",
      "[Broken image](https://images.example.com/broken.png)",
      "`https://images.example.com/code.png`",
      "![Embedded](https://images.example.com/embedded.png)",
      "[Embedded link](https://images.example.com/embedded.png)",
    ].join("\n\n");

    app.sessions = [sessionSummary("md-1", { preview: "Image links" })];
    app.chats.set(
      "md-1",
      chatSession("md-1", {
        model: "test",
        history: [message("assistant", content)],
      }),
    );

    await page.goto("/run/md-1");
    const reply = page.locator('[data-index="0"]');
    const previews = reply.getByAltText("Linked image", { exact: true });
    await expect(previews.filter({ visible: true })).toHaveCount(2);
    await expect(reply.getByAltText("Embedded", { exact: true })).toBeVisible();
    await expect(
      reply.getByRole("link", { name: "Documentation", exact: true }),
    ).toBeVisible();
    await expect(reply.getByText("Failed to load image")).toHaveCount(0);
    await expect(
      reply.getByRole("link", { name: "Open image in new tab" }),
    ).toHaveCount(2);
    expect(requests.filter((url) => url.includes("first.png"))).toHaveLength(1);
    expect(requests.some((url) => url.includes("code.png"))).toBe(false);

    const link = reply
      .getByRole("link", { name: "Open image in new tab" })
      .nth(1);
    await expect(link).toHaveAttribute(
      "href",
      "https://images.example.com/render?id=2",
    );
    await expect(link).toHaveAttribute("target", "_blank");
    await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  test("preserves lists, line breaks, code blocks, tables, math, and link attributes", async ({
    page,
    app,
  }) => {
    // Markdown probes external links as potential images; return HTML so probes settle cleanly.
    await app.onHttp("https://example.com/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "External docs" }),
    );
    await app.onHttp("http://example.com/**", (route) =>
      route.fulfill({ contentType: "text/html", body: "External docs" }),
    );
    // Worktrees symlink node_modules outside Vite's fs.allow list; stub KaTeX font requests.
    await app.onHttp("**/katex/dist/fonts/**", (route) =>
      route.fulfill({
        status: 200,
        contentType: "font/woff2",
        body: Buffer.alloc(0),
      }),
    );
    const content = [
      "```\nUnlabeled code\nwith two lines\n```",
      "Local weights awaken,\nCode flows through the quiet night,\nThinking whispers softly.",
      "3. First step\n4. Second step\n   - Nested bullet",
      "- First bullet\n- Second bullet",
      "[External docs](https://example.com/docs) and [Protocol relative](//example.com/docs).",
      "[Jump](#details) and [Email](mailto:hello@example.com).",
      "| Name | Value |\n| --- | --- |\n| Answer | 42 |",
      "The ball costs $0.05, so $2x + 1.00 = 1.10$.",
      "$$\n\\frac{a}{b}\n$$",
    ].join("\n\n");

    app.sessions = [sessionSummary("md-2", { preview: "Markdown" })];
    app.chats.set(
      "md-2",
      chatSession("md-2", {
        model: "test",
        history: [message("assistant", content)],
      }),
    );

    await page.goto("/run/md-2");
    const reply = page.locator('[data-index="0"]');
    await expect(reply.locator("ol")).toHaveCSS("list-style-type", "decimal");
    await expect(reply.locator("ol")).toHaveAttribute("start", "3");
    await expect(reply.locator("ul")).toHaveCount(2);
    for (const list of await reply.locator("ul").all()) {
      await expect(list).toHaveCSS("list-style-type", "disc");
    }
    await expect(reply.locator("ol ul li")).toHaveText("Nested bullet");

    const poem = reply
      .locator("p")
      .filter({ hasText: "Local weights awaken," });
    await expect(poem.locator("br")).toHaveCount(2);
    await expect(reply.locator("pre")).toHaveText(
      "Unlabeled code\nwith two lines",
    );
    await expect(reply.locator("pre br")).toHaveCount(0);
    await expect(reply.getByRole("cell", { name: "42" })).toBeVisible();

    const math = reply.locator("p").filter({ hasText: "The ball costs" });
    await expect(math).toContainText("The ball costs $0.05, so");
    await expect(math.locator(".katex")).toHaveCount(1);
    await expect(math.locator("annotation")).toHaveText("2x + 1.00 = 1.10");
    await expect(reply.locator(".katex-display annotation")).toHaveText(
      "\\frac{a}{b}",
    );

    for (const name of ["External docs", "Protocol relative"]) {
      const link = reply.getByRole("link", { name, exact: true });
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
    for (const name of ["Jump", "Email"]) {
      await expect(
        reply.getByRole("link", { name, exact: true }),
      ).not.toHaveAttribute("target");
    }
  });

  test("opens sources in a new tab and displays attached images", async ({
    page,
    app,
  }) => {
    await app.onHttp("**/api/favicons/**", (route) =>
      route.fulfill({ status: 204 }),
    );
    app.on(AttachmentService.method.getAttachmentData, () => ({
      data: TINY_PNG,
      mimeType: "image/png",
      name: "lighthouse.png",
    }));

    app.sessions = [sessionSummary("md-3", { preview: "Sources" })];
    app.chats.set(
      "md-3",
      chatSession("md-3", {
        model: "test",
        history: [
          message("assistant", "Here is the lighthouse history.", {
            attachments: [
              {
                kind: {
                  case: "image",
                  value: {
                    id: "00000000-0000-4000-8000-000000000001",
                    name: "lighthouse.png",
                    mimeType: "image/png",
                    size: 68,
                  },
                },
              },
              {
                kind: {
                  case: "webSource",
                  value: {
                    title: "Lighthouse history",
                    url: "https://www.example.com/lighthouses",
                  },
                },
              },
            ],
          }),
        ],
      }),
    );

    await page.goto("/run/md-3");
    const reply = page.locator('[data-index="0"]');
    await expect(
      reply.getByAltText("lighthouse.png", { exact: true }),
    ).toBeVisible();

    const toggle = reply.getByRole("button", { name: "1 source" });
    const source = reply.getByRole("link", { name: /Lighthouse history/ });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(source).toBeHidden();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(source).toHaveText("Lighthouse historyexample.com");
    await expect(source).toHaveAttribute("target", "_blank");
    await expect(source).toHaveAttribute("rel", "noopener noreferrer");
  });
});
