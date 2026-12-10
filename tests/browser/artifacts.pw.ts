import { readFile } from "node:fs/promises";
import { WorkspaceFileAttachment_WorkspaceKind } from "../../src/gen/euler/v1/attachments_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import {
  ArtifactEntry_Kind,
  WorkspaceService,
} from "../../src/gen/euler/v1/workspace_pb";
import {
  type MockApp,
  RpcFailure,
  chatSession,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

const HTML_STATUS = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>Queue service status</title>
  <style>
    body { margin: 0; padding: 24px; background: #f0f4f8; color: #183153; }
    .status { color: #166534; }
  </style>
</head>
<body>
  <main>
    <span class="status">All systems operational</span>
    <h1>Queue service status</h1>
    <details><summary>Release notes</summary><p>Workers now retry transient failures.</p></details>
    <p style="color: #64748b">Use Show source to inspect the HTML and CSS.</p>
  </main>
</body>
</html>`;

const README_MD =
  "# Workspace notes\n\nA preview with **formatted text**.\n\n```sh\ncurl https://queue.example.com/health\n```";

const SERVER_TS =
  'import { serve } from "bun";\n\nserve({ fetch: () => new Response("ok") });\n';

const LATENCY_SVG = new TextEncoder().encode(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400" viewBox="0 0 640 400"><rect width="640" height="400" fill="#20242c"/></svg>',
);

const TEXT_FILES: Record<string, string> = {
  "docs/status.html": HTML_STATUS,
  "docs/readme.md": README_MD,
  "src/server.ts": SERVER_TS,
};

const ALL_PATHS = [
  ...Object.keys(TEXT_FILES),
  "empty/",
  "assets/latency.svg",
  "large.txt",
];

function listEntries(path: string) {
  const prefix = path === "." ? "" : `${path}/`;
  const entries = new Map<
    string,
    { name: string; path: string; kind: ArtifactEntry_Kind }
  >();
  for (const file of ALL_PATHS) {
    if (!file.startsWith(prefix)) continue;
    const suffix = file.slice(prefix.length);
    const name = suffix.split("/")[0];
    if (!name) continue;
    entries.set(name, {
      name,
      path: `${prefix}${name}`,
      kind: suffix.includes("/")
        ? ArtifactEntry_Kind.DIRECTORY
        : ArtifactEntry_Kind.FILE,
    });
  }
  return [...entries.values()].sort((a, b) =>
    a.kind === b.kind
      ? a.name.localeCompare(b.name)
      : a.kind === ArtifactEntry_Kind.DIRECTORY
        ? -1
        : 1,
  );
}

function setupArtifactsChat(app: MockApp) {
  const history = [
    message("user", "Put together the queue service files."),
    message(
      "assistant",
      "Start with [the notes](docs/readme.md) or open [the HTML status page](docs/status.html). Also check [large.txt](large.txt) and [missing.md](missing.md).",
      {
        attachments: [
          {
            kind: {
              case: "file",
              value: {
                id: "30a14710-74b8-4aa0-aa40-90e9b5ac606e",
                name: "readme.md",
                path: "docs/readme.md",
                size: BigInt(README_MD.length),
                sessionId: "art-1",
                workspaceKind: WorkspaceFileAttachment_WorkspaceKind.SANDBOX,
              },
            },
          },
        ],
      },
    ),
  ];
  app.sessions = [sessionSummary("art-1", { preview: "Queue service" })];
  app.chats.set("art-1", chatSession("art-1", { model: "test", history }));
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(WorkspaceService.method.listArtifacts, ({ path }) => ({
    entries: listEntries(path),
  }));
  app.on(WorkspaceService.method.previewArtifact, ({ path }) => {
    if (path === "assets/latency.svg") {
      return {
        preview: {
          path,
          content: {
            case: "image" as const,
            value: { mediaType: "image/svg+xml", data: LATENCY_SVG },
          },
        },
      };
    }
    if (path === "large.txt") {
      return new RpcFailure(
        "failed_precondition",
        "Preview is limited to files up to 1 MB",
      );
    }
    const content = TEXT_FILES[path];
    if (content === undefined) {
      return new RpcFailure("not_found", "File no longer exists");
    }
    return {
      preview: {
        path,
        content: { case: "text" as const, value: content },
      },
    };
  });
}

test.describe("artifacts", { tag: "@desktop" }, () => {
  test("browses folders, previews markdown/code/images, refreshes, and handles errors", async ({
    page,
    app,
  }) => {
    setupArtifactsChat(app);
    let holdPreview: (() => void) | null = null;
    let holdNextPreview = false;
    app.on(WorkspaceService.method.previewArtifact, async ({ path }) => {
      if (holdNextPreview) {
        holdNextPreview = false;
        await new Promise<void>((resolve) => {
          holdPreview = resolve;
        });
      }
      if (path === "assets/latency.svg") {
        return {
          preview: {
            path,
            content: {
              case: "image" as const,
              value: { mediaType: "image/svg+xml", data: LATENCY_SVG },
            },
          },
        };
      }
      const content = TEXT_FILES[path];
      if (content === undefined) {
        return new RpcFailure("not_found", "File no longer exists");
      }
      return {
        preview: { path, content: { case: "text" as const, value: content } },
      };
    });

    await page.goto("/run/art-1");
    await page.getByRole("button", { name: "Toggle artifacts" }).click();
    const sidebar = page.getByRole("complementary", { name: "Artifacts" });

    await sidebar.getByRole("button", { name: "empty", exact: true }).click();
    await expect(sidebar.getByText("No files in this folder.")).toBeVisible();

    await sidebar.getByRole("button", { name: "docs", exact: true }).click();
    await sidebar
      .getByRole("button", { name: "readme.md", exact: true })
      .click();
    await expect(
      sidebar.getByRole("heading", { name: "Workspace notes" }),
    ).toBeVisible();

    await sidebar
      .getByRole("button", { name: "Show source", exact: true })
      .click();
    await expect(sidebar.locator("pre")).toContainText("# Workspace notes");
    await expect(sidebar.locator("code span[style]").first()).toBeVisible();

    await sidebar
      .getByRole("button", { name: "Show rendered preview" })
      .click();
    const refreshPreview = sidebar.getByRole("button", {
      name: "Refresh preview",
    });
    holdNextPreview = true;
    await refreshPreview.click();
    await expect(refreshPreview).toBeDisabled();
    await expect(refreshPreview).toHaveAttribute("aria-busy", "true");
    holdPreview!();
    await expect(refreshPreview).toBeEnabled();

    await sidebar.getByRole("button", { name: "Back to files" }).click();
    // Opening and refreshing a file preserves expanded folders.
    await expect(
      sidebar.getByRole("button", { name: "readme.md", exact: true }),
    ).toBeVisible();
    const refreshFiles = sidebar.getByRole("button", { name: "Refresh files" });
    await refreshFiles.click();
    await expect(refreshFiles).toBeEnabled();
    await expect(
      sidebar.getByRole("button", { name: "readme.md", exact: true }),
    ).toBeVisible();

    await sidebar.getByRole("button", { name: "src", exact: true }).click();
    await sidebar
      .getByRole("button", { name: "server.ts", exact: true })
      .click();
    await expect(sidebar.locator("pre")).toContainText(
      'import { serve } from "bun"',
    );
    await expect(sidebar.locator("code span[style]").first()).toBeVisible();

    await sidebar.getByRole("button", { name: "Back to files" }).click();
    await sidebar.getByRole("button", { name: "assets", exact: true }).click();
    await sidebar
      .getByRole("button", { name: "latency.svg", exact: true })
      .click();
    const image = sidebar.getByRole("img", { name: "latency.svg" });
    await expect(image).toBeVisible();
    await expect
      .poll(() =>
        image.evaluate((element) => (element as HTMLImageElement).naturalWidth),
      )
      .toBe(640);

    await page.getByRole("button", { name: "Toggle artifacts" }).click();
    await page.getByRole("button", { name: "the notes", exact: true }).click();
    await expect(
      sidebar.getByRole("heading", { name: "Workspace notes" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(
      page.getByRole("button", { name: "Toggle artifacts" }),
    ).toHaveAttribute("aria-expanded", "false");

    await page.getByRole("button", { name: "missing.md", exact: true }).click();
    await expect(sidebar.getByRole("alert")).toContainText(
      "File no longer exists",
    );
  });

  test("resizes with pointer and keyboard and persists width across reload", async ({
    page,
    app,
  }) => {
    setupArtifactsChat(app);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/run/art-1");

    const sidebar = page.locator("#artifact-sidebar");
    const toggle = page.getByRole("button", { name: "Toggle artifacts" });
    await expect(sidebar).toHaveAttribute("inert", "");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    const handle = page.getByRole("separator", {
      name: "Resize artifact sidebar",
    });
    const initial = Number(await handle.getAttribute("aria-valuenow"));
    const bounds = (await handle.boundingBox())!;
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 100);
    await page.mouse.down();
    await page.mouse.move(bounds.x + bounds.width / 2 - 100, bounds.y + 100, {
      steps: 5,
    });
    await page.mouse.up();
    await expect(sidebar).toHaveCSS("width", `${initial + 100}px`);

    await handle.focus();
    await page.keyboard.press("ArrowLeft");
    await expect(sidebar).toHaveCSS("width", `${initial + 116}px`);

    await toggle.click();
    await expect(sidebar).toHaveAttribute("inert", "");
    await page.reload();
    await toggle.click();
    await expect(sidebar).toHaveCSS("width", `${initial + 116}px`);

    await handle.focus();
    await page.keyboard.press("Home");
    await expect(sidebar).toHaveCSS("width", "320px");
    await expect(sidebar).toHaveCSS("transition-property", "none");
  });

  test("file cards preview without downloading and downloads are explicit", async ({
    page,
    app,
  }) => {
    setupArtifactsChat(app);
    app.onStream(WorkspaceService.method.downloadFile, ({ path }) => {
      if (path === "large.txt") {
        return [
          {
            part: { case: "info" as const, value: { mediaType: "text/plain" } },
          },
          {
            part: {
              case: "chunk" as const,
              value: new TextEncoder().encode("a".repeat(1024 * 1024 + 1)),
            },
          },
        ];
      }
      return [
        {
          part: {
            case: "info" as const,
            value: { mediaType: "text/markdown" },
          },
        },
        {
          part: {
            case: "chunk" as const,
            value: new TextEncoder().encode(TEXT_FILES[path] ?? ""),
          },
        },
      ];
    });

    await page.goto("/run/art-1");
    let downloads = 0;
    page.on("download", () => downloads++);

    await page
      .getByRole("button", { name: "Preview readme.md", exact: true })
      .click();
    const sidebar = page.getByRole("complementary", { name: "Artifacts" });
    await expect(
      sidebar.getByRole("heading", { name: "Workspace notes" }),
    ).toBeVisible();
    expect(downloads).toBe(0);

    const pending = page.waitForEvent("download");
    await sidebar
      .getByRole("button", { name: "Download file", exact: true })
      .click();
    const downloaded = await pending;
    expect(downloaded.suggestedFilename()).toBe("readme.md");
    const content = await readFile((await downloaded.path())!, "utf8");
    expect(content).toContain("# Workspace notes");
    expect(content).toContain("**formatted text**");
    expect(downloads).toBe(1);

    await page.getByRole("button", { name: "Toggle artifacts" }).click();
    await page.getByRole("button", { name: "large.txt", exact: true }).click();
    await expect(sidebar.getByRole("alert")).toContainText("1 MB");

    const largePending = page.waitForEvent("download");
    await sidebar
      .getByRole("button", { name: "Download file", exact: true })
      .click();
    const large = await largePending;
    expect(large.suggestedFilename()).toBe("large.txt");
    expect((await readFile((await large.path())!)).length).toBe(
      1024 * 1024 + 1,
    );
  });

  test("renders sandboxed HTML with embedded CSS and toggles source", async ({
    page,
    app,
  }) => {
    setupArtifactsChat(app);
    app.allowError(/Blocked script execution in 'about:srcdoc'/);
    await page.goto("/run/art-1");
    await page
      .getByRole("button", { name: "the HTML status page", exact: true })
      .click();

    const sidebar = page.getByRole("complementary", { name: "Artifacts" });
    const iframe = sidebar.locator("iframe");
    const frame = page.frameLocator(
      'iframe[title="HTML preview: docs/status.html"]',
    );

    await expect(
      frame.getByRole("heading", { name: "Queue service status" }),
    ).toBeVisible();
    await expect(frame.locator("body")).toHaveCSS(
      "background-color",
      "rgb(240, 244, 248)",
    );
    await expect(frame.locator(".status")).toHaveCSS(
      "color",
      "rgb(22, 101, 52)",
    );
    await expect(frame.getByText("Use Show source")).toHaveCSS(
      "color",
      "rgb(100, 116, 139)",
    );
    await expect(iframe).toHaveAttribute("sandbox", "");
    // Artifact CSS must not leak into the surrounding sidebar.
    await expect(sidebar).not.toHaveCSS(
      "background-color",
      "rgb(240, 244, 248)",
    );

    await frame.getByText("Release notes", { exact: true }).click();
    await expect(frame.getByText("Workers now retry")).toBeVisible();

    await sidebar
      .getByRole("button", { name: "Show source", exact: true })
      .click();
    await expect(iframe).toHaveCount(0);
    await expect(sidebar.locator("pre")).toContainText("<!doctype html>");
    await expect(sidebar.locator("pre")).toContainText("<style>");
    await expect(sidebar.locator("code span[style]").first()).toBeVisible();

    await sidebar
      .getByRole("button", { name: "Show rendered preview" })
      .click();
    await expect(
      frame.getByRole("heading", { name: "Queue service status" }),
    ).toBeVisible();
  });
});
