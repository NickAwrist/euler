import { McpServerService } from "../../src/gen/euler/v1/mcp_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { Step_Kind, Step_Status } from "../../src/gen/euler/v1/steps_pb";
import {
  T0,
  at,
  expect,
  message,
  ollamaModel,
  sessionSummary,
  test,
} from "./support/test";

const src =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a9X0AAAAASUVORK5CYII=";
const icons = [{ src }];

test(
  "MCP icons are shared by tools, composer, and historical traces",
  { tag: "@desktop" },
  async ({ page, app }) => {
    const step = (toolName: string, result: string, toolIcons = icons) => ({
      kind: Step_Kind.TOOL_CALL,
      status: Step_Status.DONE,
      toolName,
      toolIcons,
      result,
    });

    app.sessions = [
      sessionSummary("icons", {
        preview: "Icons",
        createdAt: at(T0),
        updatedAt: at(T0),
      }),
    ];
    app.chats.set("icons", {
      model: "test",
      history: [
        message("assistant", "Echoed hello.", {
          steps: [
            step("mcp__removed__echo", "hello"),
            step("mcp__old__echo", "Legacy MCP call", []),
            step("bash", "Built-in call", []),
          ],
        }),
      ],
    });
    app.models = [ollamaModel("test", { name: "Test" })];

    app.on(McpServerService.method.listServers, () => ({
      servers: [
        {
          id: "test",
          name: "test",
          url: "https://mcp.example",
          enabled: true,
          createdAt: at(T0),
          updatedAt: at(T0),
        },
      ],
    }));
    app.on(McpServerService.method.testServer, () => ({
      result: {
        case: "connected" as const,
        value: {
          icons,
          tools: [
            { name: "echo", icons },
            {
              name: "broken",
              icons: [{ src: "data:image/png;base64,broken" }],
            },
          ],
        },
      },
    }));
    app.on(McpServerService.method.listTools, () => ({
      tools: [{ name: "mcp__test__echo", description: "Echo text", icons }],
    }));
    app.on(PreferenceService.method.listPermissionTools, () => ({ tools: [] }));
    app.on(ProviderService.method.getOllamaConfig, () => ({}));

    await page.goto("/customization/tools");
    const tools = page.locator("section[aria-labelledby='mcp-servers']");
    await expect(tools.locator("img")).toHaveCount(2);
    await expect(
      tools
        .getByRole("listitem")
        .filter({ hasText: "broken" })
        .locator(".lucide-plug"),
    ).toBeVisible();
    await expect(tools.locator("img").first()).toHaveAttribute("src", src);

    await page.goto("/run/icons");
    await expect(page.getByText("Echoed hello.")).toBeVisible();
    const input = page.getByPlaceholder("Send a message...");
    await input.fill("/echo");
    await expect(page.locator("#command-picker img")).toHaveAttribute(
      "src",
      src,
    );
    await input.press("Escape");

    const traceButton = page.getByRole("button", {
      name: "View trace",
      exact: true,
    });
    if (!(await traceButton.isVisible())) {
      await page
        .getByRole("button", { name: "More message actions", exact: true })
        .last()
        .click();
    }
    await traceButton.click();

    const trace = page.getByRole("dialog", {
      name: "Execution Trace",
      exact: true,
    });
    await expect(trace.locator("img")).toHaveAttribute("src", src);
    await expect(trace.locator(".lucide-plug")).toHaveCount(1);
    await expect(trace.locator(".lucide-wrench")).toHaveCount(1);
  },
);
