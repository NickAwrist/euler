import { expect, test } from "bun:test";
import {
  createMcpServers,
  setMcpServerEnabled,
} from "../../../src/db/mcpServers";
import { openUserMcpTools } from "../../../src/mcp/userTools";
import { MCP_TEST_TOKEN, startMcpTestServer } from "../../support/mcpServer";
import { net } from "../../support/net";
import { newUser } from "../../support/users";

test("agents get tools from enabled, reachable MCP servers", async () => {
  const user = newUser();
  const mcp = startMcpTestServer();
  net.on(
    (url) => url.hostname === "unreachable.mcp.test",
    () => Promise.reject(new Error("ECONNREFUSED")),
  );

  const auth = { Authorization: `Bearer ${MCP_TEST_TOKEN}` };
  const [, disabled] = createMcpServers(user.id, [
    { name: "test", url: mcp.url, headers: auth },
    { name: "off", url: mcp.url, headers: auth },
    { name: "down", url: "http://unreachable.mcp.test/mcp", headers: {} },
  ]);
  if (!disabled) throw new Error("expected server");
  setMcpServerEnabled(user.id, disabled.id, false);

  const toolSet = await openUserMcpTools(user.id, new AbortController().signal);
  try {
    expect(toolSet.tools.map((tool) => tool.name)).toEqual([
      "mcp__test__echo",
      "mcp__test__fail",
    ]);
    const [echo, fail] = toolSet.tools;
    expect(echo?.toTool().function.parameters).toMatchObject({
      type: "object",
      required: ["text"],
    });
    expect(await echo?.execute({ text: "hi" })).toEqual({
      text: "hi",
      failed: false,
    });
    expect(await fail?.execute({})).toEqual({ text: "boom", failed: true });
  } finally {
    await toolSet.close();
    mcp.close();
  }
});
