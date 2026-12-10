import { WorkspaceFileAttachment_WorkspaceKind } from "../../src/gen/euler/v1/attachments_pb";
import { DebugService } from "../../src/gen/euler/v1/debug_pb";
import { DirectoryService } from "../../src/gen/euler/v1/directories_pb";
import { FeatureId } from "../../src/gen/euler/v1/features_pb";
import { McpServerService } from "../../src/gen/euler/v1/mcp_pb";
import {
  Appearance_ChatWidth,
  PreferenceService,
} from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../src/gen/euler/v1/sessions_pb";
import {
  ArtifactEntry_Kind,
  WorkspaceService,
} from "../../src/gen/euler/v1/workspace_pb";
import {
  type MessageInit,
  type MockApp,
  T0,
  at,
  chatFeatures,
  chatSession,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

function setupSidebarChat(
  app: MockApp,
  history: MessageInit[] = [message("user", "Check the sidebar controls.")],
) {
  app.sessions = [
    sessionSummary("sidebar-test", {
      preview: "Sidebar test chat",
      customTitle: undefined,
      updatedAt: at(T0),
    }),
  ];
  app.chats.set(
    "sidebar-test",
    chatSession("sidebar-test", { model: "test", history }),
  );
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(McpServerService.method.listTools, () => ({ tools: [] }));
}

function mockArtifactEntries(
  app: MockApp,
  entries: (
    path: string,
  ) => { name: string; path: string; directory?: boolean }[],
) {
  app.on(WorkspaceService.method.listArtifacts, ({ path }) => ({
    entries: entries(path).map((entry) => ({
      name: entry.name,
      path: entry.path,
      kind: entry.directory
        ? ArtifactEntry_Kind.DIRECTORY
        : ArtifactEntry_Kind.FILE,
    })),
  }));
}

test.describe("chat sidebar desktop", { tag: "@desktop" }, () => {
  test("toggles chats and artifacts sidebars with buttons, keyboard shortcut, and breakpoint", async ({
    page,
    app,
  }) => {
    setupSidebarChat(app);
    await page.goto("/");

    const toggle = page.getByRole("button", {
      name: "Toggle chats",
      exact: true,
    });
    const panel = page.locator("#app-sidebar");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle.locator("svg")).toHaveClass(/lucide-panel-left-close/);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(toggle.locator("svg")).toHaveClass(/lucide-panel-left$/);
    await expect(panel).toHaveAttribute("inert", "");

    // Keyboard shortcut and button reflect the same state.
    await page.keyboard.press("Control+b");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(toggle.locator("svg")).toHaveClass(/lucide-panel-left-close/);

    await panel.getByRole("button", { name: /Sidebar test chat/ }).click();
    await expect(
      page.getByText("Check the sidebar controls.", { exact: true }),
    ).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");

    const right = page.getByRole("button", {
      name: "Toggle artifacts",
      exact: true,
    });
    await expect(right.locator("svg")).toHaveClass(/lucide-panel-right$/);
    await right.click();
    await expect(right.locator("svg")).toHaveClass(/lucide-panel-right-close/);
    await expect(right).toHaveAttribute("aria-expanded", "true");
    await right.click();
    await expect(right).toHaveAttribute("aria-expanded", "false");

    // Crossing into the mobile drawer breakpoint collapses the chat list.
    await page.setViewportSize({ width: 390, height: 900 });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  test("workspace changes refresh open artifacts without remounting the chat", async ({
    page,
    app,
  }) => {
    setupSidebarChat(app, [
      message(
        "assistant",
        "Open [notes](docs/notes.md). These are code: `foo.bar`, `v1.2`, `a/b`.",
        {
          attachments: [
            {
              kind: {
                case: "file",
                value: {
                  id: "30a14710-74b8-4aa0-aa40-90e9b5ac606e",
                  name: "fib.py",
                  path: "fib.py",
                  size: 10n,
                  sessionId: "sidebar-test",
                  workspaceKind: WorkspaceFileAttachment_WorkspaceKind.SANDBOX,
                },
              },
            },
          ],
        },
      ),
    ]);
    let local = false;
    let previews = 0;
    app.on(DirectoryService.method.listDirectory, () => ({
      path: "/demo/local",
      exact: true,
      directories: [
        { name: ".cache", path: "/demo/local/.cache" },
        { name: "src", path: "/demo/local/src" },
      ],
    }));
    app.on(WorkspaceService.method.selectDirectory, () => {
      local = true;
      return {
        workspace: {
          kind: {
            case: "local" as const,
            value: { path: "/demo/local", label: "local" },
          },
        },
      };
    });
    mockArtifactEntries(app, (path) =>
      path === "."
        ? [{ name: "docs", path: "docs", directory: true }]
        : [{ name: "notes.md", path: "docs/notes.md" }],
    );
    app.on(WorkspaceService.method.previewArtifact, () => {
      previews++;
      return {
        preview: {
          path: "docs/notes.md",
          content: {
            case: "text" as const,
            value: local ? "# Local notes" : "# Sandbox notes",
          },
        },
      };
    });

    await page.goto("/run/sidebar-test");
    for (const code of ["foo.bar", "v1.2", "a/b"]) {
      await expect(
        page.locator("code").filter({ hasText: code }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: code, exact: true }),
      ).toHaveCount(0);
    }

    const composer = page.getByPlaceholder("Send a message...");
    const originalComposer = await composer.elementHandle();
    const toggle = page.getByRole("button", { name: "Toggle artifacts" });
    await toggle.click();

    const prefetched = app.nextCall(WorkspaceService.method.previewArtifact);
    await page.getByRole("button", { name: "docs", exact: true }).click();
    await prefetched;

    await page.getByRole("button", { name: "notes.md", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Sandbox notes" }),
    ).toBeVisible();
    expect(previews).toBe(1);

    const fileChip = page.getByRole("button", { name: "Preview fib.py" });
    await expect(fileChip).toBeEnabled();

    await composer.fill("/directory");
    await composer.press("Enter");
    const directoryDialog = page.getByRole("dialog", {
      name: "Choose working directory",
    });
    await expect(
      directoryDialog.getByText("src", { exact: true }),
    ).toBeVisible();
    await expect(directoryDialog.getByText(".cache")).toHaveCount(0);
    await directoryDialog.getByLabel("Show hidden folders").check();
    await expect(directoryDialog.getByText(".cache")).toBeVisible();

    await page
      .getByRole("textbox", { name: "Folder path" })
      .fill("/demo/local");
    await page.getByRole("button", { name: "Use this folder" }).click();
    await expect(directoryDialog).toBeHidden();
    await expect(fileChip).toBeDisabled();
    await expect(
      page.getByText(
        "Created in this chat's private workspace. Run /sandbox to view.",
      ),
    ).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(
      await originalComposer!.evaluate((element) => element.isConnected),
    ).toBe(true);
    await expect(
      page.getByRole("button", { name: "Back to files" }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "docs", exact: true }),
    ).toHaveAttribute("aria-expanded", "false");

    await page.getByRole("button", { name: "docs", exact: true }).click();
    await page.getByRole("button", { name: "notes.md", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Local notes" }),
    ).toBeVisible();
    expect(previews).toBe(2);
  });

  test("links another chat's workspace", async ({ page, app }) => {
    setupSidebarChat(app);
    app.sessions = [
      sessionSummary("sidebar-test", {
        preview: "Sidebar test chat",
        updatedAt: at(T0 + 1000),
      }),
      sessionSummary("builder", {
        preview: "Builder chat",
        updatedAt: at(T0),
      }),
    ];
    app.on(WorkspaceService.method.linkWorkspace, () => ({
      workspace: {
        kind: {
          case: "sandbox" as const,
          value: { linked: { workspaceId: "builder", sessionId: "builder" } },
        },
      },
    }));

    await page.goto("/run/sidebar-test");
    const composer = page.getByPlaceholder("Send a message...");
    await composer.fill("/li");
    await expect(
      page.getByRole("button", { name: /Return this chat/ }),
    ).toHaveCount(0);
    await composer.press("Enter");

    const dialog = page.getByRole("dialog", {
      name: "Link a chat's workspace",
    });
    await expect(dialog.getByText("Sidebar test chat")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Builder chat" }).click();
    await expect(dialog).toBeHidden();
    expect(
      app
        .calls(WorkspaceService.method.linkWorkspace)
        .map((c) => c.sourceSessionId),
    ).toEqual(["builder"]);
    await expect(
      page.getByText("Linked to Builder chat's workspace"),
    ).toBeVisible();

    await composer.fill("/");
    await expect(
      page.getByRole("button", { name: /Return this chat/ }),
    ).toBeVisible();
  });

  test("preserves collapsed state, artifact preview, and width across reload", async ({
    page,
    app,
  }) => {
    setupSidebarChat(app);
    mockArtifactEntries(app, () => [{ name: "notes.md", path: "notes.md" }]);
    app.on(WorkspaceService.method.previewArtifact, ({ path }) => ({
      preview: {
        path,
        content: { case: "text" as const, value: "# Notes" },
      },
    }));
    app.on(WorkspaceService.method.previewArtifact, ({ path }) => ({
      preview: {
        path,
        content: { case: "text" as const, value: "# Saved preview" },
      },
    }));

    await page.goto("/run/sidebar-test");
    const chatsToggle = page.getByRole("button", {
      name: "Toggle chats",
      exact: true,
    });
    await chatsToggle.click();
    await expect(chatsToggle).toHaveAttribute("aria-expanded", "false");

    const artifactsToggle = page.getByRole("button", {
      name: "Toggle artifacts",
    });
    await artifactsToggle.click();
    await page.getByRole("button", { name: "notes.md", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "Saved preview" }),
    ).toBeVisible();

    const resize = page.getByRole("separator", {
      name: "Resize artifact sidebar",
    });
    const savedWidth = app.nextCall(PreferenceService.method.updatePreferences);
    await resize.press("ArrowLeft");
    const width = await resize.getAttribute("aria-valuenow");
    await savedWidth;

    await page.reload();
    await expect(chatsToggle).toHaveAttribute("aria-expanded", "false");
    await expect(artifactsToggle).toHaveAttribute("aria-expanded", "true");
    await expect(
      page.getByRole("heading", { name: "Saved preview" }),
    ).toBeVisible();
    await expect(resize).toHaveAttribute("aria-valuenow", width!);

    await chatsToggle.click();
    await artifactsToggle.click();
    await page.reload();
    await expect(chatsToggle).toHaveAttribute("aria-expanded", "true");
    await expect(artifactsToggle).toHaveAttribute("aria-expanded", "false");
  });

  test("rename starts empty, ignores unchanged saves, and export/debug work", async ({
    page,
    app,
  }) => {
    setupSidebarChat(app);
    app.on(DebugService.method.previewPrompt, () => ({
      systemPrompt: "Debug prompt",
    }));
    app.on(PreferenceService.method.getEnvironment, () => ({}));
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: { connected: false },
    }));

    await page.goto("/");
    await page.getByRole("button", { name: "Chat options" }).click();
    await expect(page.getByRole("menuitem")).toHaveText([
      "Rename",
      "Export",
      "Delete",
    ]);

    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();
    const input = page.getByLabel("Display name");
    await expect(input).toHaveValue("");
    await expect(input).toHaveAttribute("placeholder", "Sidebar test chat");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(input).toHaveCount(0);
    expect(app.calls(SessionService.method.updateSession)).toHaveLength(0);

    await page.getByRole("button", { name: "Chat options" }).click();
    const downloadPromise = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "Export", exact: true }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe("sidebar-test-chat.md");
    const stream = await download.createReadStream();
    let transcript = "";
    for await (const chunk of stream) transcript += chunk.toString();
    expect(transcript).toMatch(
      /^# Sidebar test chat\n\n- Exported: .+\n- Model: test\n\nUSER\n===\nCheck the sidebar controls\.$/,
    );

    await page
      .locator("#app-sidebar")
      .getByRole("button", { name: /Sidebar test chat/ })
      .click();
    await expect(page.locator("main .workspace-header")).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Debug inspector", exact: true }),
    ).toHaveCount(0);

    await page.getByRole("button", { name: "Settings", exact: true }).click();
    const developerTools = page
      .locator("details")
      .filter({ hasText: "Developer tools" });
    await expect(developerTools).not.toHaveAttribute("open", "");
    await developerTools.locator("summary").click();
    const showDebug = page.getByRole("switch", {
      name: /Display debug button/,
    });
    await expect(showDebug).not.toBeChecked();
    await showDebug.check();
    await page
      .getByRole("button", { name: "Save settings", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Save settings", exact: true }),
    ).toBeHidden();
    await page.getByRole("button", { name: "Back to chat" }).click();

    await page
      .getByRole("button", { name: "Debug inspector", exact: true })
      .click();
    await expect(
      page.getByRole("dialog", { name: "Debug", exact: true }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Close debug inspector", exact: true })
      .click();
  });

  test("keeps a remembered files panel closed for an empty workspace", async ({
    page,
    app,
  }) => {
    setupSidebarChat(app);
    app.setDefaultPreferences({
      layout: { artifactState: { open: true, workspace: "" } },
    });

    const listed = app.nextCall(WorkspaceService.method.listArtifacts);
    await page.goto("/run/sidebar-test");
    await listed;
    await expect(page).toHaveTitle("Sidebar test chat · Euler");

    const toggle = page.getByRole("button", { name: "Toggle artifacts" });
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.getByText("No files in this folder.")).toBeVisible();

    // Escape belongs to whatever has focus; only the panel's own Escape closes it.
    await page.getByPlaceholder("Send a message...").press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await page.getByRole("button", { name: "Refresh files" }).press("Escape");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
  });

  test("draws tabs and commands from running features and hides without one", async ({
    page,
    app,
  }) => {
    setupSidebarChat(app);
    app.features = chatFeatures.map((feature) =>
      feature.id === FeatureId.FILES
        ? { ...feature, enabled: false }
        : feature.id === FeatureId.SUBAGENTS
          ? { ...feature, unavailableReason: "unavailable" }
          : feature,
    );
    app.skills = [
      {
        id: "review",
        name: "review",
        description: "Review code",
        instructions: "Review code",
        userInvocable: true,
        disableModelInvocation: false,
        createdAt: at(T0),
        updatedAt: at(T0),
      },
    ];

    await page.goto("/run/sidebar-test");
    const toggle = page.getByRole("button", { name: "Toggle artifacts" });
    await toggle.click();
    await expect(
      page.getByRole("group", { name: "Sidebar view" }).getByRole("button"),
    ).toHaveText(["Jobs"]);
    expect(app.calls(WorkspaceService.method.listArtifacts)).toHaveLength(0);

    const composer = page.getByPlaceholder("Send a message...");
    await composer.fill("/");
    const picker = page.locator("#command-picker");
    await expect(picker.getByRole("button")).toHaveText([
      /\/directory/,
      /\/link/,
    ]);
    const skills = page.locator("#skill-picker");
    await composer.fill("$");
    await expect(skills.getByRole("button")).toHaveText([/\$review/]);

    app.features = [];
    await page.reload();
    await expect(composer).toBeVisible();
    await expect(toggle).toHaveCount(0);
    await expect(page.locator("#artifact-sidebar")).toHaveCount(0);
    await composer.fill("/");
    await expect(picker.getByRole("button")).toHaveCount(0);
    await composer.fill("$");
    await expect(skills).toHaveCount(0);
  });

  test("jumps to the latest message after scrolling up", async ({
    page,
    app,
  }) => {
    setupSidebarChat(
      app,
      Array.from({ length: 40 }, (_, i) =>
        message(i % 2 ? "assistant" : "user", `Message ${i}`),
      ),
    );
    await page.goto("/run/sidebar-test");
    const latest = page.getByText("Message 39", { exact: true });
    const jump = page.getByRole("button", { name: "Jump to latest" });
    await expect(latest).toBeInViewport();
    await expect(jump).toHaveCount(0);

    await page.mouse.move(720, 300);
    await page.mouse.wheel(0, -3000);
    await expect(jump).toBeVisible();
    await expect(latest).not.toBeInViewport();

    await jump.click();
    await expect(latest).toBeInViewport();
    await expect(jump).toHaveCount(0);
  });

  test("panels slide over empty space, make room when configured, and preserve wide width on narrow windows", async ({
    page,
    app,
    user,
  }) => {
    setupSidebarChat(app);
    mockArtifactEntries(app, () => [{ name: "notes.md", path: "notes.md" }]);
    app.on(WorkspaceService.method.previewArtifact, ({ path }) => ({
      preview: {
        path,
        content: { case: "text" as const, value: "# Notes" },
      },
    }));
    app.setDefaultPreferences({
      appearance: { sidebarAnimationMs: 0 },
      layout: { artifactWidth: 560 },
    });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/run/sidebar-test");

    const chats = page.getByRole("button", {
      name: "Toggle chats",
      exact: true,
    });
    const artifacts = page.getByRole("button", { name: "Toggle artifacts" });
    const composer = page.locator(".pointer-events-auto.relative");

    // Closing chats leaves the chat centered; reopening over empty space keeps margin-left 0.
    await chats.click();
    const centeredBox = (await composer.boundingBox())!;
    await chats.click();
    await expect(page.locator("main")).toHaveCSS("margin-left", "0px");
    const withChatsBox = (await composer.boundingBox())!;
    expect(Math.abs(withChatsBox.x - centeredBox.x)).toBeLessThanOrEqual(2);

    // Opening the 560px artifact panel nudges the chat clear of it.
    await chats.click();
    await artifacts.click();
    await expect
      .poll(async () => (await composer.boundingBox())!.x)
      .toBeLessThan(centeredBox.x - 100);

    // Explicit shift-for-panels preferences apply direct main margins.
    app.prefs.delete(user);
    app.setDefaultPreferences({
      appearance: {
        sidebarAnimationMs: 0,
        shiftForChatList: true,
        shiftForArtifacts: true,
      },
      layout: { artifactWidth: 800 },
    });
    await page.setViewportSize({ width: 1000, height: 900 });
    await page.reload();
    await expect(page.locator("#artifact-sidebar")).toHaveCSS("width", "400px");

    await page.setViewportSize({ width: 1600, height: 900 });
    await artifacts.click();
    await expect(page.locator("#artifact-sidebar")).toHaveCSS("width", "800px");
    await expect(page.locator("main")).toHaveCSS("margin-right", "800px");

    // Clicking the resize handle while clamped on a narrow window must not overwrite the saved 800px preference.
    await page.setViewportSize({ width: 1000, height: 900 });
    await expect(page.locator("#artifact-sidebar")).toHaveCSS("width", "400px");
    await page
      .getByRole("separator", { name: "Resize artifact sidebar" })
      .click();
    await page.setViewportSize({ width: 1600, height: 900 });
    await expect(page.locator("#artifact-sidebar")).toHaveCSS("width", "800px");
  });
});

test.describe("chat sidebar mobile", { tag: "@mobile" }, () => {
  test("drawer opens, selects a chat, closes, and stays full width without horizontal overflow", async ({
    page,
    app,
  }) => {
    setupSidebarChat(app);
    app.setDefaultPreferences({
      appearance: {
        chatWidth: Appearance_ChatWidth.FULL,
        shiftForChatList: true,
      },
    });
    await page.goto("/");

    const toggle = page.getByRole("button", {
      name: "Toggle chats",
      exact: true,
    });
    const panel = page.locator("#app-sidebar");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(panel).toHaveAttribute("inert", "");

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    await expect(page.locator("main")).toHaveCSS("margin-left", "0px");
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await panel.getByRole("button", { name: /Sidebar test chat/ }).click();
    await expect(
      page.getByText("Check the sidebar controls.", { exact: true }),
    ).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");

    const right = page.getByRole("button", {
      name: "Toggle artifacts",
      exact: true,
    });
    await right.click();
    await expect(right).toHaveAttribute("aria-expanded", "true");
    await expect(toggle).toBeHidden();
    await right.click();
    await expect(toggle).toBeVisible();
  });

  test("contains scrolling at drawer boundaries without scrolling the document", async ({
    page,
    app,
  }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    app.sessions = Array.from({ length: 40 }, (_, i) =>
      sessionSummary(`scroll-${i}`, {
        preview: `Conversation ${i + 1}`,
        updatedAt: at(T0 - i * 1000),
      }),
    );
    await page.goto("/");

    const toggle = page.getByRole("button", {
      name: "Toggle chats",
      exact: true,
    });
    await toggle.click();
    const panel = page.locator("#app-sidebar");
    await expect
      .poll(async () => Math.round((await panel.boundingBox())!.x))
      .toBe(0);
    const list = panel.locator(".overflow-y-auto");
    await expect(list).toBeVisible();
    await expect(
      panel.getByRole("button", { name: /Conversation 1\b/ }),
    ).toBeVisible();

    for (const root of [page.locator("html"), page.locator("body")]) {
      await expect(root).toHaveCSS("overscroll-behavior-y", "none");
      await expect(root).toHaveCSS("overflow-y", "hidden");
    }
    await expect(list).toHaveCSS("overscroll-behavior-y", "contain");

    const bounds = (await list.boundingBox())!;
    await page.mouse.move(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height / 2,
    );
    await page.mouse.wheel(0, 300);
    await expect
      .poll(() => list.evaluate((el) => el.scrollTop))
      .toBeGreaterThan(0);

    for (const delta of [3000, 200, -3000, -200]) {
      await page.mouse.wheel(0, delta);
      await expect
        .poll(() => list.evaluate((el) => el.scrollTop))
        .toBe(
          delta > 0
            ? await list.evaluate((el) => el.scrollHeight - el.clientHeight)
            : 0,
        );
      expect(await page.evaluate(() => window.scrollY)).toBe(0);
    }

    await expect(
      panel.getByRole("button", { name: "Settings", exact: true }),
    ).toBeInViewport();
  });
});
