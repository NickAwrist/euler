import { AgentService } from "../../src/gen/euler/v1/agent_pb";
import { McpServerService } from "../../src/gen/euler/v1/mcp_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../src/gen/euler/v1/sessions_pb";
import { UsageService } from "../../src/gen/euler/v1/usage_pb";
import {
  type MockApp,
  RpcFailure,
  T0,
  at,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

function setupNavApp(app: MockApp) {
  app.sessions = ["a", "b"].map((id) =>
    sessionSummary(id, { preview: `Conversation ${id}`, updatedAt: at(T0) }),
  );
  for (const id of ["a", "b"]) {
    app.chats.set(id, {
      model: "test",
      history: [message("user", `Stored ${id}`)],
    });
  }
  app.on(McpServerService.method.listTools, () => ({ tools: [] }));
  app.on(McpServerService.method.listServers, () => ({ servers: [] }));
  app.on(PreferenceService.method.listPermissionTools, () => ({ tools: [] }));
  app.on(PreferenceService.method.getEnvironment, () => ({}));
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(ProviderService.method.getApiKey, () => ({}));
  app.on(ProviderService.method.getChatGptStatus, () => ({}));
  app.fail(UsageService.method.getUsage, "unavailable", "Usage unavailable");
  app.fail(
    ProviderService.method.getModelCatalog,
    "unavailable",
    "Catalog unavailable",
  );
}

test.describe("view navigation", { tag: "@desktop" }, () => {
  test("preserves Back, Forward, reload, tabs and sidebar preference", async ({
    page,
    app,
    user,
  }) => {
    setupNavApp(app);
    await page.goto("/run/a");
    await page
      .getByRole("button", { name: /Conversation b/ })
      .first()
      .click();
    await expect(page.getByText("Stored b", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/general$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/run\/b$/);
    await expect(page.getByText("Stored b", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("complementary", { name: "Chats" }),
    ).toBeVisible();
    await page.goForward();
    await expect(
      page.getByRole("heading", { name: "Settings", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Ollama", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/ollama$/);
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Test connection", exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.reload();
    await expect(
      page.getByText("Default Model", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(page.getByText("Stored b", { exact: true })).toBeVisible();

    for (const view of ["Customization", "Usage"]) {
      const label = view === "Usage" ? "Usage insights" : view;
      await page.getByRole("button", { name: label, exact: true }).click();
      await page.reload();
      await expect(
        page.getByRole("heading", { name: label, exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Back to chat" }).click();
      await expect(
        page.getByRole("complementary", { name: "Chats" }),
      ).toBeVisible();
    }
    expect(app.prefs.get(user)?.layout.sidebarCollapsed).not.toBe(true);
  });

  test("keeps unsaved customization on Back and resumes approved departure", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    await page.goto("/run/a");
    await page
      .getByRole("button", { name: "Customization", exact: true })
      .click();
    await page.getByPlaceholder("Enter your name").fill("Unsaved");
    await page.goBack();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page).toHaveURL(/\/customization\/personalization$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/customization\/personalization$/);
    await page
      .getByRole("button", { name: "Keep editing", exact: true })
      .last()
      .click();
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue(
      "Unsaved",
    );
    await page.goBack();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(page).toHaveURL(/\/run\/a$/);
    await page.goForward();
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue("");
    await page.getByPlaceholder("Enter your name").fill("Saved");
    await page.goBack();
    await page.getByRole("button", { name: "Save & leave" }).click();
    await expect(page).toHaveURL(/\/run\/a$/);
    await page.goForward();
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue("Saved");
  });

  test("opens fresh view links without replacing them with the saved chat", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    await page.addInitScript(() =>
      sessionStorage.setItem("activeSessionId", "b"),
    );
    for (const [path, heading] of [
      ["/settings/openrouter", "Settings"],
      ["/customization", "Customization"],
      ["/usage", "Usage insights"],
    ] as const) {
      await page.goto(path);
      await expect(page).toHaveURL(new RegExp(`${path}$`));
      await expect(
        page.getByRole("heading", { name: heading, exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Back to chat" }).click();
      await expect(page).toHaveURL(/\/run\/b$/);
      await expect(page.getByText("Stored b", { exact: true })).toBeVisible();
    }
  });

  test("keeps settings open when Save and leave fails", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    app.fail(
      ProviderService.method.updateOllamaConfig,
      "internal",
      "Unavailable",
      "INTERNAL_ERROR",
    );
    await page.goto("/run/a");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Ollama", exact: true }).click();
    await page.getByRole("textbox").fill("http://changed.test");
    await page.getByRole("button", { name: "Back to chat" }).click();
    await page.getByRole("button", { name: "Save & leave" }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/ollama$/);
    await page
      .getByRole("button", { name: "Keep editing", exact: true })
      .last()
      .click();
    // The server's reason is shown; "Failed to save Ollama URL" is only the fallback.
    await expect(page.getByText("Unavailable", { exact: true })).toBeVisible();
  });

  test("remembers General after Choose models and preserves a collapsed sidebar", async ({
    page,
    app,
    user,
  }) => {
    setupNavApp(app);
    await page.goto("/run/a");
    await page.getByRole("button", { name: "Toggle chats" }).click();
    await expect(
      page.getByRole("button", { name: "Toggle chats" }),
    ).toHaveAttribute("aria-expanded", "false");
    await page
      .getByRole("button", { name: "Model: Test", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Choose models", exact: true })
      .click();
    await expect(page).toHaveURL(/\/settings\/openrouter$/);
    await expect(
      page.getByRole("heading", { name: /OpenRouter API key/ }),
    ).toBeVisible();
    await page.getByRole("button", { name: "General", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/general$/);
    await page.reload();
    await expect(page).toHaveURL(/\/settings\/general$/);
    await expect(
      page.getByText("Default Model", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(page.getByText("Stored a", { exact: true })).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Toggle chats" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(app.prefs.get(user)?.layout.sidebarCollapsed).toBe(true);
  });

  test("stays in Customization when a chat sent from Home is saved", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    const created = Promise.withResolvers<void>();
    app.runtimes.set("b", {
      sequence: 1n,
      history: [message("user", "Stored b")],
    });
    app.on(SessionService.method.createSession, async () => {
      await created.promise;
      return { id: "b" };
    });
    app.on(AgentService.method.sendMessage, () => ({}));

    await page.goto("/");
    await page.getByPlaceholder("Send a message...").fill("First message");
    await page.getByRole("button", { name: "Send message" }).click();
    await page
      .getByRole("button", { name: "Customization", exact: true })
      .click();
    await page.getByPlaceholder("Enter your name").fill("Keep this draft");
    const started = app.nextCall(AgentService.method.sendMessage);
    created.resolve();
    expect((await started).sessionId).toBe("b");
    await expect(page).toHaveURL(/\/customization\/personalization$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue(
      "Keep this draft",
    );
    await page.getByRole("button", { name: "Back to chat" }).click();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByText("Stored b", { exact: true })).toBeVisible();
  });

  test("deletes an empty chat left with Back", async ({ page, app }) => {
    setupNavApp(app);
    app.chats.set("b", { model: "test", history: [] });
    app.on(SessionService.method.deleteSession, () => ({}));

    await page.goto("/run/a");
    await page.getByRole("button", { name: /Conversation b/ }).click();
    await expect(
      page.getByRole("heading", { name: "What are we working on today?" }),
    ).toBeVisible();
    const deleted = app.nextCall(SessionService.method.deleteSession);
    await page.goBack();
    await expect(page.getByText("Stored a", { exact: true })).toBeVisible();
    expect((await deleted).id).toBe("b");
  });

  test("protects dirty settings after a markdown footnote history entry", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    app.chats.set("a", {
      model: "test",
      history: [message("assistant", "A note[^1].\n\n[^1]: Footnote content.")],
    });
    await page.goto("/run/a");
    await page.getByRole("link", { name: "1", exact: true }).click();
    await expect(page).toHaveURL(/#user-content-fn-1$/);
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByText("Developer tools", { exact: true }).click();
    await page.getByRole("switch", { name: "Display debug button" }).click();
    await page.goBack();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expect(page).toHaveURL(/\/settings\/general$/);
    await page
      .getByRole("button", { name: "Keep editing", exact: true })
      .last()
      .click();
    await page.getByRole("button", { name: "Ollama", exact: true }).click();
    await expect(page).toHaveURL(/\/settings\/ollama$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/settings\/general$/);
    await page.goBack();
    await page.getByRole("button", { name: "Discard changes" }).click();
    await expect(page).toHaveURL(/\/run\/a#user-content-fn-1$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/settings\/general$/);
  });

  test("restores the saved chat when loading Home", async ({ page, app }) => {
    setupNavApp(app);
    await page.addInitScript(() =>
      sessionStorage.setItem("activeSessionId", "b"),
    );
    await page.goto("/");
    await expect(page).toHaveURL(/\/run\/b$/);
    await expect(page.getByText("Stored b", { exact: true })).toBeVisible();
  });

  test("keeps an ephemeral chat at its URL and counts down its expiry", async ({
    page,
    app,
  }) => {
    const now = T0 + 12 * 60 * 60_000;
    // Just over an hour, so it counts down in minutes once the hour is up.
    const expiresAt = now + 60 * 60_000 + 30_000;
    await page.clock.install({ time: now });
    setupNavApp(app);

    app.on(SessionService.method.createSession, () => {
      app.sessions = [
        sessionSummary("e", {
          preview: "",
          updatedAt: at(now),
          expiresAt: at(expiresAt),
        }),
        ...app.sessions,
      ];
      app.chats.set("e", {
        model: "test",
        history: [],
        expiresAt: at(expiresAt),
      });
      app.runtimes.set("e", { history: [], sequence: 1n });
      return { id: "e", expiresAt: at(expiresAt) };
    });
    app.on(SessionService.method.deleteSession, () => ({}));
    app.on(AgentService.method.sendMessage, ({ sessionId, content }) => {
      if (sessionId === "e") {
        const history = [
          message("user", content),
          message("assistant", "Ephemeral reply"),
        ];
        app.sessions = app.sessions.map((s) =>
          s.id === "e" ? { ...s, preview: content } : s,
        );
        app.chats.set("e", {
          model: "test",
          history,
          expiresAt: at(expiresAt),
        });
        app.runtimes.set("e", { history, sequence: 2n });
      }
      return {};
    });

    const badge = page.getByTitle(
      "Messages and files are deleted when this chat expires.",
    );
    const listedExpiry = page.locator("#app-sidebar").getByText(/^Expires in/);

    await page.goto("/run/a");
    await expect(badge).toHaveCount(0);
    const createCall = app.nextCall(SessionService.method.createSession);
    await page.getByTitle("Ephemeral chat - deleted automatically").click();
    await expect(page).toHaveURL(/\/run\/e$/);
    expect((await createCall).ephemeral).toBe(true);
    await expect(badge).toContainText("Expires in 1h");
    // Only the ephemeral chat lists an expiry.
    await expect(listedExpiry).toHaveText(["Expires in 1h"]);
    await page.getByPlaceholder("Send a message...").fill("Keep me");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Ephemeral reply")).toBeVisible();

    // Both displays change the moment the hour is up, not a minute after
    // each one mounted.
    await page.clock.fastForward("00:31");
    await expect(badge).toContainText("Expires in 59m");
    await expect(listedExpiry).toHaveText(["Expires in 59m"]);

    // It is saved until it expires, so leaving neither asks nor deletes it.
    await page.getByRole("button", { name: /Conversation b/ }).click();
    await expect(page.getByText("Stored b", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(badge).toHaveCount(0);
    await page.goBack();
    await expect(page).toHaveURL(/\/run\/e$/);
    await expect(page.getByText("Ephemeral reply")).toBeVisible();
    await expect(badge).toContainText("Expires in 59m");
    await page.reload();
    await expect(page.getByText("Ephemeral reply")).toBeVisible();
    await expect(badge).toBeVisible();
    expect(app.calls(SessionService.method.deleteSession)).toEqual([]);
  });

  test("expires customization approval when a later guard cancels", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    await page.goto("/run/a");
    await page
      .getByRole("button", { name: "Customization", exact: true })
      .click();
    await page.getByPlaceholder("Enter your name").fill("Unsaved");
    // A second owner of unsaved state can reject an otherwise approved exit.
    await page.evaluate(async () => {
      const modulePath = "/ui/lib/navigation.ts";
      const { addNavigationGuard } = await import(modulePath);
      addNavigationGuard(async () => false);
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      await page.goBack();
      await page.getByRole("button", { name: "Discard changes" }).click();
      await expect(page.getByRole("dialog")).toHaveCount(0);
      await expect(page).toHaveURL(/\/customization\/personalization$/);
      await expect(page.getByPlaceholder("Enter your name")).toHaveValue(
        "Unsaved",
      );
    }
  });

  test("guards unsaved appearance and applies it only on Save and leave", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    await page.goto("/settings/appearance");
    await page.getByLabel("Font style", { exact: true }).selectOption("serif");
    await page.getByRole("button", { name: "Back to chat" }).click();
    const dialog = page.getByRole("dialog", { name: "Leave settings?" });
    await expect(
      dialog.getByRole("list", { name: "Changed settings" }),
    ).toContainText("Font style");
    await expect(page.locator("html")).toHaveAttribute("data-font", "default");
    await dialog
      .getByRole("button", { name: "Discard changes", exact: true })
      .click();
    await expect(page).not.toHaveURL(/settings/);
    await expect(page.locator("html")).toHaveAttribute("data-font", "default");
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    await expect(page.getByLabel("Font style", { exact: true })).toHaveValue(
      "default",
    );
    await page.getByLabel("Font style", { exact: true }).selectOption("geist");
    await page.getByRole("button", { name: "Back to chat" }).click();
    await dialog
      .getByRole("button", { name: "Save & leave", exact: true })
      .click();
    await expect(page).not.toHaveURL(/settings/);
    await expect(page.locator("html")).toHaveAttribute("data-font", "geist");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-font", "geist");
  });

  test("opens customization subroutes and restores them on reload", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    for (const [tab, label] of [
      ["personalization", "Personalization"],
      ["skills", "Skills"],
      ["tools", "Tools"],
    ] as const) {
      await page.goto(`/customization/${tab}`);
      const button = page.getByRole("button", { name: label, exact: true });
      await expect(button).toHaveAttribute("aria-current", "page");
      await page.reload();
      await expect(button).toHaveAttribute("aria-current", "page");
      await expect(
        page.getByRole("heading", { name: "Customization", exact: true }),
      ).toBeVisible();
    }
    for (const path of ["/customization", "/customization/unknown"]) {
      await page.goto(path);
      await expect(page.getByPlaceholder("Enter your name")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Personalization", exact: true }),
      ).toHaveAttribute("aria-current", "page");
    }
  });

  test("preserves customization drafts across tab history and guards departure", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    await page.goto("/run/a");
    await page
      .getByRole("button", { name: "Customization", exact: true })
      .click();
    await page.getByPlaceholder("Enter your name").fill("Keep this draft");
    await page.getByRole("button", { name: "Skills", exact: true }).click();
    await expect(page).toHaveURL(/\/customization\/skills$/);
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await expect(page).toHaveURL(/\/customization\/tools$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.goBack();
    await expect(
      page.getByRole("button", { name: "Skills", exact: true }),
    ).toHaveAttribute("aria-current", "page");
    await page.goBack();
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue(
      "Keep this draft",
    );
    await page.goForward();
    await expect(page).toHaveURL(/\/customization\/skills$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(
      page.getByRole("dialog", { name: "Leave customization?" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Keep editing", exact: true })
      .last()
      .click();
    await expect(page).toHaveURL(/\/customization\/skills$/);
    await page
      .getByRole("button", { name: "Personalization", exact: true })
      .click();
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue(
      "Keep this draft",
    );
    await page.getByRole("button", { name: "Back to chat" }).click();
    await page
      .getByRole("button", { name: "Save & leave", exact: true })
      .click();
    await expect(page).toHaveURL(/\/run\/a$/);
    await page.goto("/customization");
    await page.getByPlaceholder("Enter your name").fill("Root draft");
    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await expect(page).toHaveURL(/\/customization\/tools$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/customization$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue(
      "Root draft",
    );
  });

  test("returns to a failed customization draft when leaving another tab", async ({
    page,
    app,
  }) => {
    setupNavApp(app);
    await page.goto("/customization/personalization");
    await page.getByPlaceholder("Enter your name").fill("Unsaved");
    await page
      .getByRole("navigation", { name: "Customization sections" })
      .getByRole("button", { name: "Tools", exact: true })
      .click();
    await expect(page).toHaveURL(/\/customization\/tools$/);
    app.on(
      PreferenceService.method.updatePreferences,
      () => new RpcFailure("unavailable", "Save unavailable", "INTERNAL_ERROR"),
    );
    await page.getByRole("button", { name: "Back to chat" }).click();
    await page
      .getByRole("button", { name: "Save & leave", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page).toHaveURL(/\/customization\/personalization$/);
    await expect(page.getByRole("alert")).toHaveText("Save unavailable");
    await expect(page.getByPlaceholder("Enter your name")).toHaveValue(
      "Unsaved",
    );
    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(
      page.getByRole("dialog", { name: "Leave customization?" }),
    ).toBeVisible();
  });
});
