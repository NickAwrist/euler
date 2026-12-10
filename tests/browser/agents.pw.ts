import {
  AgentService,
  Agent_Kind,
  Agent_Status,
} from "../../src/gen/euler/v1/agent_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import {
  T0,
  at,
  chatSession,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

test(
  "interrupted and errored subagents show status, fixed model, trace modal, and dismissal",
  { tag: "@desktop" },
  async ({ page, app }) => {
    const history = [message("user", "Run background research")];
    const baseAgent = {
      sessionId: "agents-1",
      parentId: "main",
      kind: Agent_Kind.GENERAL,
      status: Agent_Status.IDLE,
      model: "openrouter:openai/gpt-5.6-terra",
      spawnPosition: 1,
      createdAt: at(T0),
      activity: "",
      held: false,
      interruption: undefined as string | undefined,
    };
    const agents = [
      {
        ...baseAgent,
        id: "interrupted",
        title: "Research",
        interruption:
          "Interrupted by server restart. Ready for new instructions.",
      },
      {
        ...baseAgent,
        id: "errored",
        title: "Local analysis",
        model: "qwen3:8b",
        interruption: "Model unavailable",
        activity: "Model unavailable",
      },
      {
        ...baseAgent,
        id: "working",
        title: "Long research",
        status: Agent_Status.RUNNING,
      },
    ];

    app.sessions = [sessionSummary("agents-1", { preview: "Agent chat" })];
    app.chats.set(
      "agents-1",
      chatSession("agents-1", { model: "test", history }),
    );
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    app.on(AgentService.method.getRuntime, () => ({ agents, history }));
    app.on(AgentService.method.getAgent, ({ agentId }) => ({
      agent: agents.find((entry) => entry.id === agentId),
      messages: [],
      steps: [],
    }));
    app.on(AgentService.method.cancelAgent, ({ agentId }) => {
      const target = agents.find((entry) => entry.id === agentId);
      if (target) {
        target.status = Agent_Status.COMPLETED;
        target.interruption = undefined;
      }
      return {};
    });

    await page.goto("/run/agents-1");
    await page.getByRole("button", { name: "Toggle artifacts" }).click();
    const sidebar = page.getByRole("complementary", { name: "Artifacts" });
    await sidebar.getByRole("button", { name: /^Agents/ }).click();

    const interrupted = sidebar.getByRole("button", { name: /^Research/ });
    await expect(interrupted).toContainText("Interrupted");
    await expect(interrupted).toContainText("gpt-5.6-terra");
    await expect(
      interrupted.locator('img[src="/icons/providers/openai.svg"]'),
    ).toBeVisible();
    await expect(
      interrupted.getByRole("img", { name: /Interrupted by server restart/ }),
    ).toBeVisible();
    await expect(
      sidebar
        .getByRole("button", { name: /^Long research/ })
        .getByRole("img", { name: /Interrupted/ }),
    ).toHaveCount(0);

    await interrupted.click();
    const trace = page.getByRole("dialog", { name: "Research" });
    await expect(
      trace.getByText(
        "Interrupted by server restart. Ready for new instructions.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      trace.getByText("gpt-5.6-terra", { exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trace).toBeHidden();

    const errored = sidebar.getByRole("button", { name: /^Local analysis/ });
    await expect(
      errored.getByRole("img", { name: "Model unavailable" }),
    ).toBeVisible();
    await expect(errored.locator('img[src="/icons/ollama.svg"]')).toBeVisible();
    await expect(errored).toContainText("qwen3:8b");

    await sidebar.getByRole("button", { name: "Dismiss Research" }).click();
    await sidebar.getByRole("button", { name: "Ended 1" }).click();
    await expect(
      sidebar.getByRole("button", { name: /^Research/ }),
    ).toContainText("Done");
    await expect(
      sidebar.getByRole("img", { name: /Interrupted by server restart/ }),
    ).toHaveCount(0);
  },
);
