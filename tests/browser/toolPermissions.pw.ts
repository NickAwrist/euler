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
  test("tool permission rules edit inline and save per user", async ({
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

    // Autogenerated exact-argument rules are read-only so edits cannot broaden them.
    const exact = page.getByRole("group", { name: "Rule for bash" }).first();
    await expect(exact.getByLabel("Exact arguments")).toContainText(
      '"command": "bun test"',
    );
    await expect(exact).toContainText("Only in one chat and workspace /repo");
    await expect(
      exact.getByRole("combobox", { name: "Tool", exact: true }),
    ).toHaveCount(0);

    // A saved tool that is no longer offered stays selected.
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

    // Add rule reloads the catalogue, so newly enabled tools are offered.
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
    // Lookahead is valid in JavaScript but not in RE2, which the server uses.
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

  test("tool catalogue failures are shown without inventing tools", async ({
    page,
    app,
  }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    app.on(McpServerService.method.listServers, () => ({ servers: [] }));
    app.fail(
      PreferenceService.method.listPermissionTools,
      "unavailable",
      "Catalogue offline",
    );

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
  });

  test("a slow older catalogue response does not replace a newer one", async ({
    page,
    app,
  }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    app.on(McpServerService.method.listServers, () => ({ servers: [] }));
    const oldReleased = Promise.withResolvers<void>();
    let held = 0;
    let addClicked = false;
    app.on(PreferenceService.method.listPermissionTools, async () => {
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
    // Flush microtasks so a stale response handler would have updated state by now.
    await page.evaluate(() => Promise.resolve());
    await expect(tool.getByRole("option")).toHaveText([
      "Tool",
      "All tools",
      "read_file",
    ]);
  });

  test("field match offers the selected tool's fields", async ({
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
    app.prefs.set(
      user,
      userPreferencesSchema.parse({
        toolPermissions: { rules: [unavailable] },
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

    // A saved field the tool no longer offers stays as saved.
    const stale = page.getByRole("group", { name: "Rule for bash" });
    await expect(stale.getByLabel("Field", { exact: true })).toHaveValue(
      "string:cwd",
    );
    await expect(
      stale.getByRole("option", { name: "cwd (unavailable)" }),
    ).toBeAttached();
    await expect(stale.getByLabel("Match")).toHaveValue("regex");
    await expect(stale.getByLabel("Pattern")).toHaveValue("^/tmp/");
    await expect(stale.getByRole("button", { name: "Save rule" })).toHaveCount(
      0,
    );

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
      .selectOption("manage_skills");
    const skills = page.getByRole("group", { name: "Rule for manage_skills" });
    await skills.getByLabel("Arguments").selectOption("argument");
    const field = skills.getByLabel("Field", { exact: true });
    await expect(field.getByRole("option")).toHaveText(["Field", "action"]);
    await field.selectOption("action");
    await expect(skills.getByLabel("Match").getByRole("option")).toHaveText([
      "Equals",
      "Regex",
    ]);
    const choice = skills.getByLabel("Value");
    await expect(choice.getByRole("option")).toHaveText([
      "Value",
      "list",
      "create",
      "delete",
    ]);
    await expect(
      skills.getByRole("button", { name: "Save rule" }),
    ).toBeDisabled();
    await choice.selectOption("delete");

    // A field the next tool lacks is cleared rather than carried over.
    await skills
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("resize_canvas");
    const resize = page.getByRole("group", { name: "Rule for resize_canvas" });
    await expect(resize.getByLabel("Field", { exact: true })).toHaveValue("");
    await expect(
      resize.getByRole("button", { name: "Save rule" }),
    ).toBeDisabled();
    await resize
      .getByLabel("Field", { exact: true })
      .selectOption("size.width");
    // Regex only matches text, so typed fields only offer Equals.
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

    // All tools offers every tool's fields.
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
    await expect(all.getByLabel("Match").getByRole("option")).toHaveText([
      "Equals",
    ]);
    await all.getByLabel("Value").selectOption("false");
    await all.getByRole("button", { name: "Save rule" }).click();
    await expect(all.getByRole("button", { name: "Save rule" })).toBeHidden();
    expect(saved()?.rules.at(-1)).toMatchObject({
      tool: "*",
      condition: { kind: "argument", field: "background", value: false },
    });
    expect(saved()?.rules[0]).toEqual(unavailable);
  });

  test("saved field values outlive changed tool choices", async ({
    page,
    app,
    user,
  }) => {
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
        toolPermissions: { rules: [obsolete, savedPattern] },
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
      { name: "list_files", description: "List files", fields: [] },
    ]);

    await page.goto("/customization/tools");
    const skillRules = page.getByRole("group", {
      name: "Rule for manage_skills",
    });
    const old = skillRules.first();
    const regex = skillRules.nth(1);

    // A value the field no longer offers is shown rather than blanked.
    await expect(old.getByLabel("Value")).toHaveValue("-1");
    await expect(
      old.getByRole("option", { name: "archive (unavailable)" }),
    ).toBeAttached();

    // A pattern on a choice field is edited as text, not as one of its values.
    await expect(regex.getByLabel("Match")).toHaveValue("regex");
    await expect(regex.getByLabel("Pattern")).toHaveValue("^cre");
    await expect(regex.getByRole("combobox", { name: "Value" })).toHaveCount(0);

    // Changing only the action keeps the saved condition savable.
    await regex.getByLabel("Action").selectOption("deny");
    await regex.getByRole("button", { name: "Save rule" }).click();
    await expect(regex.getByRole("button", { name: "Save rule" })).toBeHidden();
    expect(saved()?.rules[1]).toEqual({ ...savedPattern, action: "deny" });

    // A pattern is not a value, so Equals must then pick an offered one.
    await regex.getByLabel("Match").selectOption("exact");
    await expect(regex.getByLabel("Value")).toHaveValue("-1");
    await expect(
      regex.getByRole("button", { name: "Save rule" }),
    ).toBeDisabled();
    await regex.getByLabel("Value").selectOption("create");
    await expect(
      regex.getByRole("button", { name: "Save rule" }),
    ).toBeEnabled();

    // Switching a value to Regex anchors it, so it still matches the same calls.
    await old.getByLabel("Match").selectOption("regex");
    await expect(old.getByLabel("Pattern")).toHaveValue("^archive$");
    await old.getByLabel("Pattern").fill("^(create|delete)$");
    await old.getByRole("button", { name: "Save rule" }).click();
    await expect(old.getByRole("button", { name: "Save rule" })).toBeHidden();
    expect(saved()?.rules[0]).toEqual({
      ...obsolete,
      condition: {
        ...obsolete.condition,
        match: "regex",
        value: "^(create|delete)$",
      },
    });

    // Clearing a typed field resets its value control to the new field's type.
    await page.getByRole("button", { name: "Add rule" }).click();
    await page
      .getByRole("group", { name: "Rule for new rule" })
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("bash");
    const bash = page.getByRole("group", { name: "Rule for bash" });
    await bash.getByLabel("Arguments").selectOption("argument");
    await bash.getByLabel("Field", { exact: true }).selectOption("background");
    await expect(bash.getByLabel("Value").getByRole("option")).toHaveText([
      "Value",
      "true",
      "false",
    ]);
    await bash.getByLabel("Arguments").selectOption("any");
    await bash.getByLabel("Arguments").selectOption("argument");
    await expect(bash.getByRole("textbox", { name: "Value" })).toBeVisible();

    await bash.getByLabel("Field", { exact: true }).selectOption("background");
    await bash
      .getByRole("combobox", { name: "Tool", exact: true })
      .selectOption("manage_skills");
    const skills = page
      .getByRole("group", { name: "Rule for manage_skills" })
      .last();
    await expect(skills.getByLabel("Field", { exact: true })).toHaveValue("");
    await expect(skills.getByRole("textbox", { name: "Value" })).toBeVisible();
  });

  test("approvals sit above the composer without blocking it", async ({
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
    ]);
    const approvals = page.getByRole("region", { name: "Tool approvals" });
    const main = approvals.getByRole("article", {
      name: "Main agent wants to run bash",
    });
    const sub = approvals.getByRole("article", {
      name: "Research helper wants to run fetch_web_page",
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

    chat.failNext();
    await sub.getByRole("button", { name: "Deny" }).click();
    await expect(sub.getByRole("alert")).toHaveText("Runtime busy");
    await sub.getByRole("button", { name: "Retry" }).click();
    await expect(sub).toBeHidden();

    await main.getByRole("button", { name: "Allow matching calls" }).focus();
    await page.keyboard.press("Enter");
    await expect(main).toBeHidden();
    await expect(
      approvals.getByText(
        "Saved: allow matching bash calls (Identical arguments in this chat and workspace).",
      ),
    ).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    expect(chat.decisions).toEqual([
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

  test("allow once answers a single approval", async ({ page, app }) => {
    const chat = await openChat(page, app, [approval()]);
    const request = page.getByRole("article", {
      name: "Main agent wants to run bash",
    });
    await request.getByRole("button", { name: "Allow once" }).click();
    await expect(request).toBeHidden();
    expect(chat.decisions).toEqual([
      {
        approvalId: "22222222-2222-4222-8222-222222222222",
        decision: "allow_once",
      },
    ]);
    expect(chat.deleted()).toEqual([]);
    await expect(page.getByText(/^Saved:/)).toHaveCount(0);
  });

  test("a lost refresh after an answer only retries the refresh", async ({
    page,
    app,
  }) => {
    const chat = await openChat(page, app, [approval()]);
    const approvals = page.getByRole("region", { name: "Tool approvals" });
    const request = approvals.getByRole("article", {
      name: "Main agent wants to run bash",
    });
    const input = page.getByPlaceholder("Send a message...");
    await input.fill("Draft while waiting");

    chat.failRuntime(true);
    await request.getByRole("button", { name: "Allow matching calls" }).click();
    await expect(request.getByRole("alert")).toHaveText("Service Unavailable");
    await expect(request.getByRole("status")).toHaveText(
      "Answer sent. Waiting for the agent to update.",
    );
    // The answer was consumed, so the card offers no way to send it again.
    await expect(
      request.getByRole("button", { name: "Retry", exact: true }),
    ).toHaveCount(0);
    for (const name of ["Deny", "Allow matching calls", "Allow once"]) {
      await expect(request.getByRole("button", { name })).toBeDisabled();
    }
    await expect(
      approvals.getByText(
        "Saved: allow matching bash calls (Identical arguments in this chat and workspace).",
      ),
    ).toBeVisible();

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

    await approvals.getByRole("button", { name: "Undo" }).click();
    await expect(
      approvals.getByText("Removed the rule for bash."),
    ).toBeVisible();
    expect(chat.deleted()).toEqual(["33333333-3333-4333-8333-333333333333"]);
    await expect(input).toHaveValue("Draft while waiting");
  });

  test("switching chats clears the saved rule notice", async ({
    page,
    app,
  }) => {
    await openChat(page, app, [approval()]);
    const approvals = page.getByRole("region", { name: "Tool approvals" });
    await approvals
      .getByRole("article", { name: "Main agent wants to run bash" })
      .getByRole("button", { name: "Allow matching calls" })
      .click();
    const notice = page.getByText(/^Saved: allow matching bash calls/);
    await expect(notice).toBeVisible();

    const sidebar = page.getByRole("complementary", { name: "Chats" });
    await sidebar
      .getByRole("button", { name: /Other chat/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/run\/other$/);
    await expect(
      page.getByText("Unrelated work", { exact: true }),
    ).toBeVisible();
    await expect(notice).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Undo" })).toHaveCount(0);

    // Returning within the notice window must not bring back the old Undo.
    await sidebar
      .getByRole("button", { name: /Approvals/ })
      .first()
      .click();
    await expect(page).toHaveURL(/\/run\/chat$/);
    await expect(
      page.getByText("Clean the build", { exact: true }),
    ).toBeVisible();
    await expect(approvals).toHaveCount(0);
    await expect(notice).toHaveCount(0);
  });
});
