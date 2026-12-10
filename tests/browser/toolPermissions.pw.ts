import type { Page } from "@playwright/test";
import { AgentService } from "../../src/gen/euler/v1/agent_pb";
import { McpServerService } from "../../src/gen/euler/v1/mcp_pb";
import {
  ApprovalDecision,
  type ToolApprovalSchema,
} from "../../src/gen/euler/v1/permissions_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import {
  fromProtoRule,
  toProtoField,
  toProtoRule,
} from "../../src/permissions/wire";
import { preferences as toProto } from "../../src/preferences/wire";
import type {
  ToolPermissionField,
  ToolPermissionRule,
} from "../../src/schemas/toolPermissions";
import { userPreferencesSchema } from "../../src/schemas/userPreferences";
import {
  type Init,
  type MockApp,
  RpcFailure,
  T0,
  at,
  expect,
  message,
  openRouterModel,
  sessionSummary,
  test,
} from "./support/test";

type Tool = {
  name: string;
  description: string;
  fields: ToolPermissionField[];
};

function listTools(tools: Tool[]) {
  return {
    tools: tools.map((tool) => ({
      ...tool,
      fields: tool.fields.map(toProtoField),
    })),
  };
}

function mockToolsPage(app: MockApp, tools: Tool[]) {
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(McpServerService.method.listServers, () => ({ servers: [] }));
  app.on(PreferenceService.method.listPermissionTools, () => listTools(tools));
}

const model = openRouterModel("anthropic/claude-sonnet", {
  name: "Claude Sonnet",
  lab: "Anthropic",
});

type ApprovalInit = Init<typeof ToolApprovalSchema>;

function approval(overrides: ApprovalInit = {}): ApprovalInit {
  return {
    id: "22222222-2222-4222-8222-222222222222",
    sessionId: "chat",
    agentId: "main",
    agentTitle: "Main agent",
    tool: "bash",
    arguments: { command: "rm -rf build" },
    workspacePath: "/repo",
    reason: "Tool calls ask before running.",
    matchingScope: "Identical arguments in this chat and workspace",
    ...overrides,
  };
}

async function openChat(page: Page, app: MockApp, approvals: ApprovalInit[]) {
  const decisions: { approvalId: string; decision: string }[] = [];
  let failNext = false;
  let failRuntime = false;

  app.sessions = [
    sessionSummary("chat", {
      preview: "Approvals",
      createdAt: at(T0),
      updatedAt: at(T0),
    }),
    sessionSummary("other", {
      preview: "Other chat",
      createdAt: at(T0),
      updatedAt: at(T0),
    }),
  ];
  app.chats.set("chat", { model: model.id });
  app.chats.set("other", { model: model.id });
  app.models = [model];

  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(McpServerService.method.listTools, () => ({ tools: [] }));
  app.on(AgentService.method.getRuntime, ({ sessionId }) => {
    if (failRuntime) {
      return new RpcFailure("unavailable", "Service Unavailable");
    }
    if (sessionId === "other") {
      return { history: [message("user", "Unrelated work")] };
    }
    return {
      history: [
        message("user", "Clean the build"),
        message("assistant", "Working on it."),
      ],
      approvals,
    };
  });
  app.on(AgentService.method.respondToApproval, ({ approvalId, decision }) => {
    if (failNext) {
      failNext = false;
      return new RpcFailure("failed_precondition", "Runtime busy", "CONFLICT");
    }
    decisions.push({
      approvalId,
      decision: ApprovalDecision[decision].toLowerCase(),
    });
    const index = approvals.findIndex((a) => a.id === approvalId);
    const [answered] = approvals.splice(index, 1);
    if (decision !== ApprovalDecision.ALLOW_MATCHING) return {};
    return {
      rule: toProtoRule({
        id: "33333333-3333-4333-8333-333333333333",
        tool: answered!.tool!,
        action: "allow",
        condition: { kind: "arguments", value: answered!.arguments ?? {} },
        sessionId: "chat",
        workspacePath: "/repo",
      }),
    };
  });

  await page.goto("/run/chat");
  return {
    decisions,
    deleted: () =>
      app
        .calls(PreferenceService.method.deletePermissionRule)
        .map((r) => r.ruleId),
    failNext: () => {
      failNext = true;
    },
    failRuntime: (fail: boolean) => {
      failRuntime = fail;
    },
  };
}

test.describe("tool permissions", { tag: "@desktop" }, () => {
  test("tool permission rules edit inline, validate regexes, and persist per user", async ({
    page,
    app,
    user,
  }) => {
    const scoped: ToolPermissionRule = {
      id: "11111111-1111-4111-8111-111111111111",
      tool: "bash",
      action: "allow",
      condition: { kind: "arguments", value: { command: "bun test" } },
      sessionId: "chat",
      workspacePath: "/repo",
    };
    const removed: ToolPermissionRule = {
      id: "55555555-5555-4555-8555-555555555555",
      tool: "old_mcp_tool",
      action: "deny",
      condition: { kind: "any" },
    };
    app.prefs.set(
      user,
      userPreferencesSchema.parse({
        toolPermissions: { rules: [scoped, removed] },
      }),
    );
    const saved = () => app.prefs.get(user)?.toolPermissions;

    // Plain-HTTP origins (e.g. over the tailnet) do not expose randomUUID.
    await page.addInitScript(() => {
      Object.defineProperty(crypto, "randomUUID", { value: undefined });
    });

    const catalogue: Tool[] = [
      {
        name: "bash",
        description: "Run a shell command",
        fields: [{ path: "command", type: "string" }],
      },
    ];
    mockToolsPage(app, catalogue);

    let failNextPut = true;
    app.on(PreferenceService.method.putPermissionRule, (req) => {
      if (failNextPut) {
        failNextPut = false;
        return new RpcFailure("internal", "Disk full", "INTERNAL_ERROR");
      }
      const current = app.prefs.get(user) ?? userPreferencesSchema.parse({});
      const rule = fromProtoRule(req.rule!);
      const rules = current.toolPermissions.rules.filter(
        (r) => r.id !== rule.id,
      );
      const index = current.toolPermissions.rules.findIndex(
        (r) => r.id === rule.id,
      );
      rules.splice(index < 0 ? rules.length : index, 0, rule);
      const next = { ...current, toolPermissions: { rules } };
      app.prefs.set(user, next);
      return { preferences: toProto(next) };
    });

    await page.goto("/customization/tools");

    const exact = page.getByRole("group", { name: "Rule for bash" }).first();
    await expect(exact.getByLabel("Exact arguments")).toContainText(
      '"command": "bun test"',
    );
    await expect(exact).toContainText("Only in one chat and workspace /repo");
    await expect(
      exact.getByRole("combobox", { name: "Tool", exact: true }),
    ).toHaveCount(0);

    const stale = page.getByRole("group", { name: "Rule for old_mcp_tool" });
    await expect(
      stale.getByRole("combobox", { name: "Tool", exact: true }),
    ).toHaveValue("old_mcp_tool");
    await expect(
      stale.getByRole("option", { name: "old_mcp_tool (unavailable)" }),
    ).toBeAttached();

    await page.getByRole("button", { name: "Add rule" }).click();
    const draft = page.getByRole("group", { name: "Rule for new rule" });
    await expect(
      draft.getByRole("button", { name: "Save rule" }),
    ).toBeDisabled();
    await draft
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("*");
    const all = page.getByRole("group", { name: "Rule for All tools" });
    await all.getByLabel("Action").selectOption("ask");
    await all.getByRole("button", { name: "Save rule" }).click();
    await expect(all.getByRole("alert")).toHaveText("Disk full");
    await all.getByRole("button", { name: "Save rule" }).click();
    await expect(all.getByRole("button", { name: "Save rule" })).toBeHidden();
    expect(saved()?.rules.at(-1)).toMatchObject({
      tool: "*",
      action: "ask",
      condition: { kind: "any" },
    });

    catalogue.push({
      name: "read_file",
      description: "Read a file",
      fields: [{ path: "path", type: "string" }],
    });
    await page.getByRole("button", { name: "Add rule" }).click();
    const next = page.getByRole("group", { name: "Rule for new rule" });
    await expect(
      next.getByRole("option", { name: "read_file" }),
    ).toBeAttached();
    await next
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("bash");
    const rule = page.getByRole("group", { name: "Rule for bash" }).last();
    await rule.getByLabel("Arguments").selectOption("argument");
    await rule.getByLabel("Field", { exact: true }).selectOption("command");
    await rule.getByLabel("Match").selectOption("regex");
    const pattern = rule.getByLabel("Pattern");
    await pattern.fill("^git push (");
    await expect(rule.getByText("Invalid or unsupported regex")).toBeVisible();
    await expect(pattern).toHaveAttribute("aria-invalid", "true");
    await expect(
      rule.getByRole("button", { name: "Save rule" }),
    ).toBeDisabled();
    await pattern.fill("^git push(?!.*--force)");
    await expect(rule.getByText("Invalid or unsupported regex")).toBeVisible();
    await pattern.fill("^git\\s+push\\b");
    await expect(rule.getByText("Invalid or unsupported regex")).toHaveCount(0);
    await rule.getByLabel("Action").selectOption("allow");
    await rule.getByRole("button", { name: "Save rule" }).click();
    await expect(rule.getByRole("button", { name: "Save rule" })).toBeHidden();
    expect(saved()?.rules.at(-1)).toMatchObject({
      tool: "bash",
      action: "allow",
      condition: {
        kind: "argument",
        field: "command",
        match: "regex",
        value: "^git\\s+push\\b",
      },
    });
    expect(saved()?.rules.at(-1)?.sessionId).toBeUndefined();

    await exact.getByRole("button", { name: "Delete rule for bash" }).click();
    await expect
      .poll(() => saved()?.rules.map((r) => r.id))
      .not.toContain(scoped.id);
    await expect(page.getByRole("dialog")).toHaveCount(0);

    await page.reload();
    await expect(
      page
        .getByRole("group", { name: "Rule for All tools" })
        .getByLabel("Action"),
    ).toHaveValue("ask");
    await expect(page.getByLabel("Pattern")).toHaveValue("^git\\s+push\\b");
  });

  test("tool catalogue surfaces failures and ignores stale out-of-order responses", async ({
    page,
    app,
  }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    app.on(McpServerService.method.listServers, () => ({ servers: [] }));
    const oldReleased = Promise.withResolvers<void>();
    let mode: "fail" | "stale-race" = "fail";
    let held = 0;
    let addClicked = false;

    app.on(PreferenceService.method.listPermissionTools, async () => {
      if (mode === "fail") {
        return new RpcFailure("unavailable", "Catalogue offline");
      }
      if (!addClicked) {
        held += 1;
        await oldReleased.promise;
        return listTools([
          { name: "bash", description: "Old catalogue", fields: [] },
        ]);
      }
      return listTools([
        { name: "read_file", description: "New catalogue", fields: [] },
      ]);
    });

    await page.goto("/customization/tools");
    await expect(page.getByText("No rules.", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Add rule" }).click();
    await expect(page.getByRole("alert")).toHaveText("Failed to load tools");
    const draft = page.getByRole("group", { name: "Rule for new rule" });
    await expect(
      draft
        .getByRole("combobox", { name: "Tool", exact: true })
        .getByRole("option"),
    ).toHaveText(["Tool", "All tools"]);

    // Reload into a slow-older vs fast-newer catalogue race.
    mode = "stale-race";
    await page.reload();
    await expect.poll(() => held).toBeGreaterThan(0);
    addClicked = true;
    await page.getByRole("button", { name: "Add rule" }).click();
    const tool = page
      .getByRole("group", { name: "Rule for new rule" })
      .getByRole("combobox", { name: "Tool", exact: true });
    await expect(
      tool.getByRole("option", { name: "read_file" }),
    ).toBeAttached();

    const stale = page.waitForResponse((response) =>
      response
        .url()
        .endsWith("/euler.v1.PreferenceService/ListPermissionTools"),
    );
    oldReleased.resolve();
    await (await stale).finished();
    await page.evaluate(() => Promise.resolve());
    await expect(tool.getByRole("option")).toHaveText([
      "Tool",
      "All tools",
      "read_file",
    ]);
  });

  test("field match enforces tool schemas while preserving obsolete fields and saved values", async ({
    page,
    app,
    user,
  }) => {
    const unavailable: ToolPermissionRule = {
      id: "66666666-6666-4666-8666-666666666666",
      tool: "bash",
      action: "deny",
      condition: {
        kind: "argument",
        field: "cwd",
        match: "regex",
        value: "^/tmp/",
      },
    };
    const obsolete: ToolPermissionRule = {
      id: "77777777-7777-4777-8777-777777777777",
      tool: "manage_skills",
      action: "deny",
      condition: {
        kind: "argument",
        field: "action",
        match: "exact",
        value: "archive",
      },
    };
    const savedPattern: ToolPermissionRule = {
      id: "88888888-8888-4888-8888-888888888888",
      tool: "manage_skills",
      action: "ask",
      condition: {
        kind: "argument",
        field: "action",
        match: "regex",
        value: "^cre",
      },
    };
    app.prefs.set(
      user,
      userPreferencesSchema.parse({
        toolPermissions: { rules: [unavailable, obsolete, savedPattern] },
      }),
    );
    const saved = () => app.prefs.get(user)?.toolPermissions;
    mockToolsPage(app, [
      {
        name: "bash",
        description: "Run a shell command",
        fields: [
          { path: "command", type: "string" },
          { path: "background", type: "boolean" },
        ],
      },
      {
        name: "manage_skills",
        description: "Manage skills",
        fields: [
          {
            path: "action",
            type: "string",
            values: ["list", "create", "delete"],
          },
        ],
      },
      {
        name: "resize_canvas",
        description: "Resize a canvas",
        fields: [{ path: "size.width", type: "number" }],
      },
      { name: "list_files", description: "List files", fields: [] },
    ]);

    await page.goto("/customization/tools");

    // Unavailable saved field and obsolete enum choice remain visible.
    const stale = page.getByRole("group", { name: "Rule for bash" });
    await expect(stale.getByLabel("Field", { exact: true })).toHaveValue(
      "string:cwd",
    );
    await expect(
      stale.getByRole("option", { name: "cwd (unavailable)" }),
    ).toBeAttached();

    const skillRules = page.getByRole("group", {
      name: "Rule for manage_skills",
    });
    const old = skillRules.first();
    const regex = skillRules.nth(1);
    await expect(old.getByLabel("Value")).toHaveValue("-1");
    await expect(
      old.getByRole("option", { name: "archive (unavailable)" }),
    ).toBeAttached();
    await expect(regex.getByLabel("Match")).toHaveValue("regex");
    await expect(regex.getByLabel("Pattern")).toHaveValue("^cre");

    // Action edit saves cleanly; switching regex -> exact requires choosing a valid option.
    await regex.getByLabel("Action").selectOption("deny");
    await regex.getByRole("button", { name: "Save rule" }).click();
    await expect(regex.getByRole("button", { name: "Save rule" })).toBeHidden();
    expect(saved()?.rules[2]).toEqual({ ...savedPattern, action: "deny" });

    await regex.getByLabel("Match").selectOption("exact");
    await expect(regex.getByLabel("Value")).toHaveValue("-1");
    await expect(
      regex.getByRole("button", { name: "Save rule" }),
    ).toBeDisabled();
    await regex.getByLabel("Value").selectOption("create");
    await expect(
      regex.getByRole("button", { name: "Save rule" }),
    ).toBeEnabled();

    // Switching an obsolete value to Regex anchors it so it still matches.
    await old.getByLabel("Match").selectOption("regex");
    await expect(old.getByLabel("Pattern")).toHaveValue("^archive$");
    await old.getByLabel("Pattern").fill("^(create|delete)$");
    await old.getByRole("button", { name: "Save rule" }).click();
    await expect(old.getByRole("button", { name: "Save rule" })).toBeHidden();

    // Tool-specific fields, typed Equals-only matches, and All tools union.
    await page.getByRole("button", { name: "Add rule" }).click();
    await page
      .getByRole("group", { name: "Rule for new rule" })
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("list_files");
    const noFields = page.getByRole("group", { name: "Rule for list_files" });
    await expect(
      noFields.getByRole("option", { name: "Field match" }),
    ).toBeDisabled();

    await noFields
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("resize_canvas");
    const resize = page.getByRole("group", { name: "Rule for resize_canvas" });
    await resize.getByLabel("Arguments").selectOption("argument");
    await resize
      .getByLabel("Field", { exact: true })
      .selectOption("size.width");
    await expect(resize.getByLabel("Match").getByRole("option")).toHaveText([
      "Equals",
    ]);
    await resize.getByLabel("Value").fill("1024");
    await resize.getByRole("button", { name: "Save rule" }).click();
    await expect(
      resize.getByRole("button", { name: "Save rule" }),
    ).toBeHidden();
    expect(saved()?.rules.at(-1)).toMatchObject({
      tool: "resize_canvas",
      condition: { kind: "argument", field: "size.width", value: 1024 },
    });

    await page.getByRole("button", { name: "Add rule" }).click();
    await page
      .getByRole("group", { name: "Rule for new rule" })
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("*");
    const all = page.getByRole("group", { name: "Rule for All tools" });
    await all.getByLabel("Arguments").selectOption("argument");
    await expect(
      all.getByLabel("Field", { exact: true }).getByRole("option"),
    ).toHaveText(["Field", "action", "background", "command", "size.width"]);
    await all.getByLabel("Field", { exact: true }).selectOption("background");
    await all.getByLabel("Value").selectOption("false");
    await all.getByRole("button", { name: "Save rule" }).click();
    await expect(all.getByRole("button", { name: "Save rule" })).toBeHidden();
    expect(saved()?.rules.at(-1)).toMatchObject({
      tool: "*",
      condition: { kind: "argument", field: "background", value: false },
    });
  });

  test("approvals sit above the composer and support allow once, deny retry, allow matching, and Undo", async ({
    page,
    app,
  }) => {
    const chat = await openChat(page, app, [
      approval(),
      approval({
        id: "44444444-4444-4444-8444-444444444444",
        agentId: "sub",
        agentTitle: "Research helper",
        tool: "fetch_web_page",
        arguments: { url: "https://example.com", background: true },
      }),
      approval({
        id: "55555555-5555-4555-8555-555555555555",
        agentId: "sub2",
        agentTitle: "Reader",
        tool: "read_file",
        arguments: { path: "README.md" },
      }),
    ]);
    const approvals = page.getByRole("region", { name: "Tool approvals" });
    const main = approvals.getByRole("article", {
      name: "Main agent wants to run bash",
    });
    const sub = approvals.getByRole("article", {
      name: "Research helper wants to run fetch_web_page",
    });
    const reader = approvals.getByRole("article", {
      name: "Reader wants to run read_file",
    });

    await expect(main.getByLabel("bash arguments")).toContainText(
      '"command": "rm -rf build"',
    );
    await expect(main).toContainText("Tool calls ask before running. In /repo");
    await expect(main).toContainText(
      "Matching calls: Identical arguments in this chat and workspace",
    );
    await expect(main).toContainText("The OS sandbox still applies.");
    await expect(sub).toContainText('"url": "https://example.com"');
    await expect(sub).toContainText("Background");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    const input = page.getByPlaceholder("Send a message...");
    const inputBox = await input.boundingBox();
    const approvalsBox = await approvals.boundingBox();
    expect(approvalsBox!.y + approvalsBox!.height).toBeLessThanOrEqual(
      inputBox!.y,
    );
    await input.fill("Draft while waiting");
    await expect(input).toHaveValue("Draft while waiting");

    // Allow once resolves a single approval without saving a rule.
    await reader.getByRole("button", { name: "Allow once" }).click();
    await expect(reader).toBeHidden();
    await expect(page.getByText(/^Saved:/)).toHaveCount(0);

    // Failed deny shows error and retries cleanly.
    chat.failNext();
    await sub.getByRole("button", { name: "Deny" }).click();
    await expect(sub.getByRole("alert")).toHaveText("Runtime busy");
    await sub.getByRole("button", { name: "Retry" }).click();
    await expect(sub).toBeHidden();

    // Allow matching saves a rule and Undo removes it while preserving composer draft.
    await main.getByRole("button", { name: "Allow matching calls" }).focus();
    await page.keyboard.press("Enter");
    await expect(main).toBeHidden();
    await expect(
      approvals.getByText(
        "Saved: allow matching bash calls (Identical arguments in this chat and workspace).",
      ),
    ).toBeVisible();
    expect(chat.decisions).toEqual([
      {
        approvalId: "55555555-5555-4555-8555-555555555555",
        decision: "allow_once",
      },
      {
        approvalId: "44444444-4444-4444-8444-444444444444",
        decision: "deny",
      },
      {
        approvalId: "22222222-2222-4222-8222-222222222222",
        decision: "allow_matching",
      },
    ]);

    await approvals.getByRole("button", { name: "Undo" }).click();
    await expect(
      approvals.getByText("Removed the rule for bash."),
    ).toBeVisible();
    expect(chat.deleted()).toEqual(["33333333-3333-4333-8333-333333333333"]);
    await expect(input).toHaveValue("Draft while waiting");
  });

  test("lost refresh retries only the refresh and switching chats clears the saved rule notice", async ({
    page,
    app,
  }) => {
    const chat = await openChat(page, app, [approval()]);
    const approvals = page.getByRole("region", { name: "Tool approvals" });
    const request = approvals.getByRole("article", {
      name: "Main agent wants to run bash",
    });
    await expect(request).toBeVisible();

    chat.failRuntime(true);
    await request.getByRole("button", { name: "Allow matching calls" }).click();
    await expect(request.getByRole("alert")).toHaveText("Service Unavailable");
    await expect(request.getByRole("status")).toHaveText(
      "Answer sent. Waiting for the agent to update.",
    );
    await expect(
      request.getByRole("button", { name: "Retry", exact: true }),
    ).toHaveCount(0);
    for (const name of ["Deny", "Allow matching calls", "Allow once"]) {
      await expect(request.getByRole("button", { name })).toBeDisabled();
    }
    const notice = page.getByText(/^Saved: allow matching bash calls/);
    await expect(notice).toBeVisible();

    chat.failRuntime(false);
    await request.getByRole("button", { name: "Retry refresh" }).focus();
    await page.keyboard.press("Enter");
    await expect(request).toBeHidden();
    expect(chat.decisions).toEqual([
      {
        approvalId: "22222222-2222-4222-8222-222222222222",
        decision: "allow_matching",
      },
    ]);

    // Switching chats clears the saved rule notice and returning does not revive Undo.
    const sidebar = page.getByRole("complementary", { name: "Chats" });
    await sidebar
      .getByRole("button", { name: /Other chat/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/run\/other$/);
    await expect(notice).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);

    await sidebar
      .getByRole("button", { name: /Approvals/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/run\/chat$/);
    await expect(approvals).toHaveCount(0);
    await expect(notice).toHaveCount(0);
  });
});
