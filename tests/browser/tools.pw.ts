import { FeatureId, FeatureService } from "../../src/gen/euler/v1/features_pb";
import {
  McpServerOAuth_GrantType,
  McpServerService,
} from "../../src/gen/euler/v1/mcp_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import {
  type McpServerInit,
  type MockApp,
  RpcFailure,
  T0,
  at,
  expect,
  test,
} from "./support/test";

function mockToolsPage(app: MockApp) {
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(McpServerService.method.listServers, () => ({ servers: [] }));
  app.on(PreferenceService.method.listPermissionTools, () => ({ tools: [] }));
}

test.describe("tools", { tag: "@desktop" }, () => {
  test("paste a config, surface errors, and list server tools", async ({
    page,
    app,
  }) => {
    mockToolsPage(app);
    const server: McpServerInit = {
      id: "server-1",
      name: "linear",
      url: "https://mcp.linear.app/mcp",
      headerNames: ["Authorization"],
      enabled: true,
      createdAt: at(T0),
      updatedAt: at(T0),
    };
    app.on(McpServerService.method.createServers, ({ config }) => {
      const { mcpServers } = JSON.parse(config) as {
        mcpServers: Record<string, { command?: string }>;
      };
      if (mcpServers.files?.command) {
        return new RpcFailure(
          "invalid_argument",
          "local (command) servers are not supported; use a remote server url",
          "INVALID_REQUEST",
        );
      }
      return { servers: [server] };
    });
    app.on(McpServerService.method.testServer, () => ({
      result: {
        case: "connected" as const,
        value: {
          tools: [{ name: "list_issues" }, { name: "create_issue" }],
        },
      },
    }));

    await page.goto("/customization/tools");
    await expect(page.getByText("No MCP servers yet.")).toBeVisible();

    await page.getByRole("button", { name: "Add", exact: true }).click();
    const config = page.getByLabel("MCP server config");
    const add = page.getByRole("dialog").getByRole("button", { name: "Add" });
    await config.fill("{ not json");
    await add.click();
    await expect(page.getByText("Config is not valid JSON")).toBeVisible();

    await config.fill(
      JSON.stringify({ mcpServers: { files: { command: "npx" } } }),
    );
    await add.click();
    await expect(
      page.getByText("local (command) servers are not supported"),
    ).toBeVisible();
    await expect(config).toHaveAttribute("aria-invalid", "true");

    await config.fill(
      JSON.stringify({ mcpServers: { linear: { url: server.url } } }),
    );
    await add.click();
    await expect(page.getByRole("dialog")).toBeHidden();
    await expect(page.getByText("headers: Authorization")).toBeVisible();

    // Tools load without a manual check.
    await expect(
      page.getByRole("list", { name: "Tools" }).getByRole("listitem"),
    ).toHaveText(["list_issues", "create_issue"]);
  });

  test("authorize MCP server via BroadcastChannel callback and disconnect", async ({
    page,
    app,
  }) => {
    await page.addInitScript(() => {
      window.open = () => null;
    });
    mockToolsPage(app);

    let connected = false;
    const makeServer = (): McpServerInit => ({
      id: "server-oauth",
      name: "notion",
      url: "https://mcp.notion.com/mcp",
      headerNames: [],
      enabled: true,
      createdAt: at(T0),
      updatedAt: at(T0),
      ...(connected
        ? {
            oauth: {
              connected: true,
              configured: false,
              grantType: McpServerOAuth_GrantType.AUTHORIZATION_CODE,
            },
          }
        : {}),
    });

    app.on(McpServerService.method.listServers, () => ({
      servers: [makeServer()],
    }));
    app.on(McpServerService.method.testServer, () =>
      connected
        ? {
            result: {
              case: "connected" as const,
              value: {
                tools: [{ name: "search_pages" }, { name: "read_page" }],
              },
            },
            authorizationRequired: false,
          }
        : {
            result: {
              case: "error" as const,
              value: "Authorization required",
            },
            authorizationRequired: true,
          },
    );
    app.on(McpServerService.method.startServerOAuth, ({ redirectOrigin }) => ({
      authorizationUrl:
        "https://auth.notion.com/authorize?client_id=dyn-1&state=s1",
      redirectUri: `${redirectOrigin}/api/mcp/oauth/callback`,
      server: makeServer(),
    }));
    app.on(McpServerService.method.disconnectServerOAuth, () => {
      connected = false;
      return { server: makeServer(), revoked: true };
    });

    await page.goto("/customization/tools");

    await expect(page.getByText("Authorization required.")).toBeVisible();
    const oauthStart = app.nextCall(McpServerService.method.startServerOAuth);
    await page.getByRole("button", { name: "Authorize" }).click();
    expect((await oauthStart).redirectOrigin).toBe(new URL(page.url()).origin);

    await expect(
      page.getByRole("link", { name: "Open sign-in page" }),
    ).toHaveAttribute(
      "href",
      "https://auth.notion.com/authorize?client_id=dyn-1&state=s1",
    );

    // Simulate popup completing GET /api/mcp/oauth/callback and posting on BroadcastChannel.
    connected = true;
    await page.evaluate(() => {
      const channel = new BroadcastChannel("euler:mcp-oauth");
      channel.postMessage({
        type: "euler:mcp-oauth",
        serverId: "server-oauth",
        ok: true,
        error: null,
      });
      channel.close();
    });

    await expect(
      page.getByRole("list", { name: "Tools" }).getByRole("listitem"),
    ).toHaveText(["search_pages", "read_page"]);
    await expect(page.getByText("OAuth connected")).toBeVisible();

    const disconnect = app.nextCall(
      McpServerService.method.disconnectServerOAuth,
    );
    await page.getByRole("button", { name: "Disconnect" }).click();
    await disconnect;
    await expect(page.getByText("Authorization required.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Authorize" })).toBeVisible();
  });

  test("finish MCP OAuth by pasting callback URL and surface callback errors", async ({
    page,
    app,
  }) => {
    await page.addInitScript(() => {
      window.open = () => null;
    });
    mockToolsPage(app);

    let connected = false;
    const makeServer = (): McpServerInit => ({
      id: "server-paste",
      name: "sentry",
      url: "https://mcp.sentry.dev/mcp",
      headerNames: [],
      enabled: true,
      createdAt: at(T0),
      updatedAt: at(T0),
      oauth: {
        connected,
        configured: true,
        grantType: McpServerOAuth_GrantType.AUTHORIZATION_CODE,
      },
    });

    app.on(McpServerService.method.listServers, () => ({
      servers: [makeServer()],
    }));
    app.on(McpServerService.method.testServer, () =>
      connected
        ? {
            result: {
              case: "connected" as const,
              value: { tools: [{ name: "list_events" }] },
            },
            authorizationRequired: false,
          }
        : {
            result: {
              case: "error" as const,
              value: "Authorization required",
            },
            authorizationRequired: true,
          },
    );
    app.on(McpServerService.method.startServerOAuth, ({ redirectOrigin }) => ({
      authorizationUrl: "https://sentry.io/oauth/authorize?state=good",
      redirectUri: `${redirectOrigin}/api/mcp/oauth/callback`,
      server: makeServer(),
    }));
    app.on(McpServerService.method.finishServerOAuth, ({ callbackUrl }) => {
      if (!callbackUrl.includes("state=good")) {
        return new RpcFailure(
          "invalid_argument",
          "OAuth session expired or state did not match",
          "INVALID_REQUEST",
        );
      }
      connected = true;
      return { server: makeServer() };
    });

    await page.goto("/customization/tools");
    const callbackBase = new URL("/api/mcp/oauth/callback", page.url()).href;

    const oauthStart = app.nextCall(McpServerService.method.startServerOAuth);
    await page.getByRole("button", { name: "Authorize" }).click();
    await oauthStart;

    const input = page.getByLabel("Callback URL for sentry");
    await input.fill(`${callbackBase}?code=abc&state=wrong`);
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(
      page.getByText("OAuth session expired or state did not match"),
    ).toBeVisible();

    await input.fill(`${callbackBase}?code=abc&state=good`);
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(
      page.getByRole("list", { name: "Tools" }).getByRole("listitem"),
    ).toHaveText(["list_events"]);
  });

  test("features save, and one the server cannot run stays off", async ({
    page,
    app,
  }) => {
    mockToolsPage(app);
    app.features = [
      {
        id: FeatureId.WEB,
        label: "Web search",
        description: "Search and fetch pages from the web.",
        toggleable: true,
        enabled: true,
      },
      {
        id: FeatureId.SANDBOX,
        label: "Sandbox",
        description: "Run commands in the active workspace.",
        toggleable: true,
        enabled: true,
        unavailableReason: "bubblewrap is not installed",
      },
      {
        id: FeatureId.MCP,
        label: "MCP servers",
        description: "Tools from the remote MCP servers you add.",
        toggleable: false,
        enabled: true,
      },
    ];
    app.on(FeatureService.method.setFeatureEnabled, ({ id, enabled }) => {
      app.features = app.features.map((feature) =>
        feature.id === id ? { ...feature, enabled } : feature,
      );
      return { features: app.features };
    });

    await page.goto("/customization/tools");
    const webSearch = page.getByRole("switch", { name: "Web search" });
    await expect(webSearch).toHaveAttribute("aria-checked", "true");
    await webSearch.click();
    await expect(webSearch).toHaveAttribute("aria-checked", "false");

    const sandboxSwitch = page.getByRole("switch", { name: "Sandbox" });
    await expect(sandboxSwitch).toBeDisabled();
    await expect(sandboxSwitch).toHaveAttribute("aria-checked", "false");
    await expect(page.getByText("bubblewrap is not installed")).toBeVisible();
    await expect(page.getByRole("switch", { name: "MCP servers" })).toHaveCount(
      0,
    );

    await page.reload();
    await expect(
      page.getByRole("switch", { name: "Web search" }),
    ).toHaveAttribute("aria-checked", "false");
  });
});
