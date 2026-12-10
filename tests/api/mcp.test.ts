import { expect, test } from "bun:test";
import { toBinary } from "@bufbuild/protobuf";
import {
  CreateServersResponseSchema,
  ListServersResponseSchema,
  McpServerOAuth_GrantType,
} from "../../src/gen/euler/v1/mcp_pb";
import { Step_Kind } from "../../src/gen/euler/v1/steps_pb";
import { openUserMcpTools } from "../../src/mcp/userTools";
import { watchEvents } from "../support/events";
import { startTestServer } from "../support/http";
import {
  MCP_CONFIDENTIAL_CLIENT_ID,
  MCP_CONFIDENTIAL_CLIENT_SECRET,
  MCP_TEST_TOKEN,
  startMcpTestServer,
  startOAuthMcpTestServer,
  startSseMcpTestServer,
} from "../support/mcpServer";
import { useScriptedModel } from "../support/model";
import { Code, rpcCode, rpcError } from "../support/rpc";
import { newUser } from "../support/users";

test("MCP server configs are validated, user scoped, and never return header values", async () => {
  const mcp = startMcpTestServer();
  const api = newUser().api.mcp;
  const other = newUser().api.mcp;

  const local = await rpcError(
    api.createServers({
      config: JSON.stringify({
        mcpServers: { files: { command: "npx", args: ["server"] } },
      }),
    }),
  );
  expect(local.code).toBe(Code.InvalidArgument);
  expect(local.rawMessage).toBe(
    "local (command) servers are not supported; use a remote server url",
  );
  expect(await rpcCode(api.createServers({ config: "{not json" }))).toBe(
    Code.InvalidArgument,
  );

  const created = await api.createServers({
    config: JSON.stringify({
      mcpServers: {
        test: {
          url: mcp.url,
          headers: { Authorization: `Bearer ${MCP_TEST_TOKEN}` },
        },
        wrong: { url: mcp.url, headers: { Authorization: "Bearer nope" } },
      },
    }),
  });
  expect(
    Buffer.from(toBinary(CreateServersResponseSchema, created)).toString(),
  ).not.toContain(MCP_TEST_TOKEN);
  expect(created.servers).toMatchObject([
    { name: "test", headerNames: ["Authorization"], enabled: true },
    { name: "wrong" },
  ]);
  const [good, bad] = created.servers;
  if (!good || !bad) throw new Error("expected two servers");

  expect(
    await rpcCode(
      api.createServers({
        config: JSON.stringify({ mcpServers: { test: { url: mcp.url } } }),
      }),
    ),
  ).toBe(Code.FailedPrecondition);

  expect((await other.listServers({})).servers).toEqual([]);
  expect(await rpcCode(other.testServer({ id: good.id }))).toBe(Code.NotFound);

  const check = await api.testServer({ id: good.id });
  expect(check.result).toMatchObject({
    case: "connected",
    value: {
      icons: [],
      tools: [
        { name: "echo", description: "Echo text.", icons: [] },
        { name: "fail", description: "Always fails.", icons: [] },
      ],
    },
  });
  const wrongCheck = await api.testServer({ id: bad.id });
  expect(wrongCheck.result.case).toBe("error");
  expect(wrongCheck.authorizationRequired).toBe(false);

  expect((await api.listTools({})).tools).toMatchObject([
    { name: "mcp__test__echo", description: "Echo text.", icons: [] },
    { name: "mcp__test__fail", description: "Always fails.", icons: [] },
  ]);
  expect((await other.listTools({})).tools).toEqual([]);

  const disabled = await api.updateServer({ id: good.id, enabled: false });
  expect(disabled.server).toMatchObject({ enabled: false });
  expect((await api.listTools({})).tools).toEqual([]);

  await api.deleteServer({ id: bad.id });
  expect((await api.listServers({})).servers).toMatchObject([
    { id: good.id, enabled: false },
  ]);
  expect(await rpcCode(api.deleteServer({ id: bad.id }))).toBe(Code.NotFound);
});

test("MCP servers that only speak HTTP+SSE connect through the fallback transport", async () => {
  const mcp = await startSseMcpTestServer();
  const user = newUser();
  const api = user.api.mcp;

  const created = await api.createServers({
    config: JSON.stringify({
      mcpServers: {
        legacy: {
          url: mcp.url,
          headers: { Authorization: `Bearer ${MCP_TEST_TOKEN}` },
        },
        unauthorized: { url: mcp.url },
      },
    }),
  });
  const [legacy, unauthorized] = created.servers;
  if (!legacy || !unauthorized) throw new Error("expected two servers");

  const check = await api.testServer({ id: legacy.id });
  if (check.result.case !== "connected") throw new Error("expected tools");
  expect(check.result.value.tools.map((tool) => tool.name)).toEqual([
    "echo",
    "fail",
  ]);

  const denied = await api.testServer({ id: unauthorized.id });
  expect(denied.authorizationRequired).toBe(true);

  const toolSet = await openUserMcpTools(user.id, new AbortController().signal);
  try {
    const echo = toolSet.tools.find((t) => t.name === "mcp__legacy__echo");
    expect(await echo?.execute({ text: "hello sse" })).toEqual({
      text: "hello sse",
      failed: false,
    });
  } finally {
    await toolSet.close();
  }
});

test("MCP OAuth supports zero-config DCR + PKCE HTTP callback, refresh rotation, and revocation", async () => {
  const oauthMcp = startOAuthMcpTestServer();
  const appServer = await startTestServer();
  const user = newUser();
  const api = user.api.mcp;
  const other = newUser().api.mcp;

  const created = await api.createServers({
    config: JSON.stringify({ mcpServers: { remote: { url: oauthMcp.url } } }),
  });
  const [server] = created.servers;
  if (!server) throw new Error("expected server");

  const initialCheck = await api.testServer({ id: server.id });
  expect(initialCheck.result.case).toBe("error");
  expect(initialCheck.authorizationRequired).toBe(true);
  expect(oauthMcp.registrations).toBe(0);

  expect(
    await rpcCode(
      other.startServerOAuth({
        id: server.id,
        redirectOrigin: appServer.url,
      }),
    ),
  ).toBe(Code.NotFound);
  expect(await rpcCode(other.disconnectServerOAuth({ id: server.id }))).toBe(
    Code.NotFound,
  );

  const started = await api.startServerOAuth({
    id: server.id,
    redirectOrigin: appServer.url,
  });
  expect(oauthMcp.registrations).toBe(1);
  expect(started.redirectUri).toBe(`${appServer.url}/api/mcp/oauth/callback`);
  expect(started.authorizationUrl).toContain("code_challenge_method=S256");

  const callbackUrl = oauthMcp.approveAuthorization(started.authorizationUrl);
  const callbackRes = await fetch(callbackUrl);
  expect(callbackRes.status).toBe(200);
  expect(callbackRes.headers.get("cache-control")).toBe("no-store");
  const callbackHtml = await callbackRes.text();
  expect(callbackHtml).toContain("Connected to remote");
  expect(callbackHtml).toContain("euler:mcp-oauth");

  const replayRes = await fetch(callbackUrl);
  expect(replayRes.status).toBe(400);

  const listed = await api.listServers({});
  const wire = Buffer.from(
    toBinary(ListServersResponseSchema, listed),
  ).toString();
  expect(wire).not.toContain("oauth-access-");
  expect(wire).not.toContain("oauth-refresh-");
  expect(listed.servers[0]?.oauth).toMatchObject({
    configured: false,
    connected: true,
    grantType: McpServerOAuth_GrantType.AUTHORIZATION_CODE,
  });

  const connectedCheck = await api.testServer({ id: server.id });
  expect(connectedCheck.authorizationRequired).toBe(false);
  expect(connectedCheck.result.case).toBe("connected");

  const toolSet = await openUserMcpTools(user.id, new AbortController().signal);
  try {
    const echo = toolSet.tools.find((t) => t.name === "mcp__remote__echo");
    expect(await echo?.execute({ text: "hello oauth" })).toEqual({
      text: "hello oauth",
      failed: false,
    });
  } finally {
    await toolSet.close();
  }

  oauthMcp.invalidateAccessTokens();
  const [r1, r2] = await Promise.all([
    api.testServer({ id: server.id }),
    api.testServer({ id: server.id }),
  ]);
  expect(r1.result.case).toBe("connected");
  expect(r2.result.case).toBe("connected");
  expect(oauthMcp.refreshes).toBe(1);

  const disconnected = await api.disconnectServerOAuth({ id: server.id });
  expect(disconnected.revoked).toBe(true);
  expect(disconnected.server?.oauth).toBeUndefined();
  expect(oauthMcp.revokedTokens).toHaveLength(1);
  expect(oauthMcp.revokedTokens[0]?.hint).toBe("refresh_token");

  const afterDisconnect = await api.testServer({ id: server.id });
  expect(afterDisconnect.authorizationRequired).toBe(true);
});

test("MCP OAuth callback redirects to the iOS app URL scheme when returnToApp is set", async () => {
  const oauthMcp = startOAuthMcpTestServer();
  const appServer = await startTestServer();
  const api = newUser().api.mcp;

  const created = await api.createServers({
    config: JSON.stringify({ mcpServers: { remote: { url: oauthMcp.url } } }),
  });
  const [server] = created.servers;
  if (!server) throw new Error("expected server");
  const start = () =>
    api.startServerOAuth({
      id: server.id,
      redirectOrigin: appServer.url,
      returnToApp: true,
    });

  const started = await start();
  const refused = new URL(started.redirectUri);
  refused.searchParams.set("error", "access_denied");
  refused.searchParams.set(
    "state",
    new URL(started.authorizationUrl).searchParams.get("state") ?? "",
  );
  const refusedRes = await fetch(refused, { redirect: "manual" });
  expect(refusedRes.status).toBe(302);
  expect(refusedRes.headers.get("location")).toBe(
    "euler://mcp-oauth?error=OAuth%20authorization%20failed%3A%20access_denied",
  );

  const callbackUrl = oauthMcp.approveAuthorization(
    (await start()).authorizationUrl,
  );
  const res = await fetch(callbackUrl, { redirect: "manual" });
  expect(res.status).toBe(302);
  expect(res.headers.get("location")).toBe("euler://mcp-oauth");
  expect((await api.listServers({})).servers[0]?.oauth?.connected).toBe(true);
});

test("MCP OAuth supports pre-registered confidential clients, manual finish, and client_credentials", async () => {
  const oauthMcp = startOAuthMcpTestServer();
  const api = newUser().api.mcp;

  const created = await api.createServers({
    config: JSON.stringify({
      mcpServers: {
        confidential: {
          url: oauthMcp.url,
          oauth: {
            clientId: MCP_CONFIDENTIAL_CLIENT_ID,
            clientSecret: MCP_CONFIDENTIAL_CLIENT_SECRET,
            scopes: ["mcp:tools"],
          },
        },
        m2m: {
          url: oauthMcp.url,
          oauth: {
            grantType: "client_credentials",
            clientId: MCP_CONFIDENTIAL_CLIENT_ID,
            clientSecret: MCP_CONFIDENTIAL_CLIENT_SECRET,
            scopes: ["mcp:tools"],
          },
        },
      },
    }),
  });

  const wire = Buffer.from(
    toBinary(CreateServersResponseSchema, created),
  ).toString();
  expect(wire).not.toContain(MCP_CONFIDENTIAL_CLIENT_SECRET);

  const [confidential, m2m] = created.servers;
  if (!confidential || !m2m) throw new Error("expected two servers");

  const lanStarted = await api.startServerOAuth({
    id: confidential.id,
    redirectOrigin: "http://euler-host.example",
  });
  expect(lanStarted.redirectUri).toMatch(
    /^http:\/\/127\.0\.0\.1:\d+\/api\/mcp\/oauth\/callback$/,
  );

  oauthMcp.setExpiresIn(5);
  const started = await api.startServerOAuth({
    id: confidential.id,
    redirectOrigin: "https://euler.example.com",
  });
  expect(oauthMcp.registrations).toBe(0);
  expect(started.redirectUri).toBe(
    "https://euler.example.com/api/mcp/oauth/callback",
  );

  const badFinish = await rpcError(
    api.finishServerOAuth({
      id: confidential.id,
      callbackUrl:
        "https://euler.example.com/api/mcp/oauth/callback?code=x&state=wrong",
    }),
  );
  expect(badFinish.code).toBe(Code.InvalidArgument);

  const callbackUrl = oauthMcp.approveAuthorization(started.authorizationUrl);
  const finished = await api.finishServerOAuth({
    id: confidential.id,
    callbackUrl,
  });
  expect(finished.server?.oauth?.connected).toBe(true);

  oauthMcp.setExpiresIn(3600);
  const confCheck = await api.testServer({ id: confidential.id });
  expect(confCheck.result.case).toBe("connected");
  expect(oauthMcp.refreshes).toBe(1);

  const m2mCheck = await api.testServer({ id: m2m.id });
  expect(m2mCheck.result.case).toBe("connected");
  expect(m2mCheck.authorizationRequired).toBe(false);

  const m2mStarted = await api.startServerOAuth({ id: m2m.id });
  expect(m2mStarted.authorizationUrl).toBe("");
  expect(m2mStarted.server?.oauth?.connected).toBe(true);
});

test("MCP tool calls are traced with arguments, result, and server icons", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const icons = [{ src: "data:image/png;base64,AAAA" }];
  const mcp = startMcpTestServer(icons);

  await api.mcp.createServers({
    config: JSON.stringify({
      mcpServers: {
        test: {
          url: mcp.url,
          headers: { Authorization: `Bearer ${MCP_TEST_TOKEN}` },
        },
      },
    }),
  });

  model.reply(
    { tools: [{ id: "m1", name: "mcp__test__echo", args: { text: "hello" } }] },
    { text: "Echoed hello." },
  );

  const events = await watchEvents(api);
  const { id } = await api.sessions.createSession({ model: model.id });
  await api.agent.sendMessage({
    sessionId: id,
    content: "Echo hello",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");

  const { session } = await api.sessions.getSession({ id });
  expect(session?.history.at(-1)?.steps).toContainEqual(
    expect.objectContaining({
      kind: Step_Kind.TOOL_CALL,
      toolName: "mcp__test__echo",
      toolIcons: [expect.objectContaining({ src: icons[0]!.src })],
      args: { text: "hello" },
      result: "hello",
    }),
  );
});
