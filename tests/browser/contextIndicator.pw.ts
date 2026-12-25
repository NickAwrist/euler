import type { Locator, Page } from "@playwright/test";
import { Agent_Kind, Agent_Status } from "../../src/gen/euler/v1/agent_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import {
  OllamaContextWindow,
  ProviderService,
} from "../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../src/gen/euler/v1/sessions_pb";
import { Step_Kind, Step_Status } from "../../src/gen/euler/v1/steps_pb";
import {
  type MockApp,
  T0,
  at,
  chatSession,
  expect,
  message,
  ollamaModel,
  openRouterModel,
  sessionSummary,
  test,
} from "./support/test";

const llmCall = (promptTokens: number) => ({
  kind: Step_Kind.LLM_CALL,
  status: Step_Status.DONE,
  agentName: "general_agent",
  startedAt: at(T0),
  metrics: { promptTokens, outputTokens: 0 },
});

function setupChat(app: MockApp, promptTokens: number) {
  app.models = [
    ollamaModel("local", { contextLimit: 32_768 }),
    openRouterModel("lab/large", { name: "Large", contextLimit: 1_000_000 }),
    openRouterModel("lab/unknown", { name: "Unknown" }),
  ];
  app.sessions = [sessionSummary("chat")];
  const history = [
    message("user", "Hello"),
    message("assistant", "Hi there", { steps: [llmCall(promptTokens)] }),
  ];
  app.chats.set("chat", chatSession("chat", { model: "local", history }));
  app.runtimes.set("chat", {
    history,
    agents: [
      {
        id: "main",
        sessionId: "chat",
        kind: Agent_Kind.MAIN,
        status: Agent_Status.RUNNING,
      },
    ],
    activation: { id: "turn", agentId: "main", sessionId: "chat" },
  });
}

const ring = (page: Page) => page.getByRole("button", { name: /^Context: / });

async function expectAboveRing(page: Page, text: string) {
  const numbers = page.getByText(text, { exact: true });
  await expect(numbers).toBeInViewport({ ratio: 1 });
  const bounds = async (locator: Locator) => {
    const box = await locator.boundingBox();
    if (!box) throw new Error("not visible");
    return { ...box, right: box.x + box.width };
  };
  const circle = await bounds(ring(page).locator("circle").first());
  const box = await bounds(numbers);
  // Stop takes the place of Send during a turn.
  const sendIcon = await bounds(
    page
      .getByRole("button", { name: /^(Send message|Stop generation)$/ })
      .first()
      .locator("svg"),
  );
  const gap = circle.y - (box.y + box.height);
  expect(gap).toBeGreaterThan(3);
  expect(gap).toBeLessThan(5);
  // Centered on the ring, or as near as the chat's right edge allows.
  const center = circle.x + circle.width / 2;
  const chat = await bounds(page.getByRole("main"));
  expect(box.right).toBeCloseTo(
    Math.min(center + box.width / 2, chat.right - 8),
    0,
  );
  // It grows out of the ring's center.
  const origin = await numbers.evaluate((node) =>
    getComputedStyle(node).transformOrigin.split(" ").map(Number.parseFloat),
  );
  expect(box.x + origin[0]!).toBeCloseTo(center, 0);
  expect(box.y + origin[1]!).toBeCloseTo(circle.y + circle.height / 2, 0);
  // The icon's box has some empty space at the bottom.
  expect(box.y).toBeGreaterThan(sendIcon.y + sendIcon.height - 2);
}

test.describe("context indicator", { tag: "@desktop" }, () => {
  test("appears during a turn without moving the composer and shows its numbers on hover and focus", async ({
    page,
    app,
  }) => {
    setupChat(app, 16_000);
    await page.goto("/run/chat");
    await expect(page.getByText("Hi there")).toBeVisible();
    await expect(ring(page)).toHaveCount(0);

    const layout = () =>
      page
        .locator("form")
        .locator("textarea, button:not([aria-label^='Context: '])")
        .evaluateAll((nodes) =>
          nodes.map((node) => JSON.stringify(node.getBoundingClientRect())),
        );
    const before = await layout();
    await app.events.waitForSubscribe();
    app.events.push({
      sessionId: "chat",
      agentId: "main",
      payload: {
        case: "step",
        value: { activationId: "turn", position: 0, step: llmCall(18_000) },
      },
    });
    await expect(ring(page)).toHaveAccessibleName("Context: 18K of 33K tokens");
    expect(await layout()).toEqual(before);

    const numbers = page.getByText("18K of 33K tokens", { exact: true });
    await expect(numbers).toBeHidden();
    await ring(page).hover();
    await expectAboveRing(page, "18K of 33K tokens");
    expect(await layout()).toEqual(before);
    await page.getByRole("button", { name: "Stop" }).hover();
    await expect(numbers).toBeHidden();

    await page.locator("#run-model").focus();
    await page.keyboard.press("Tab");
    await expect(ring(page)).toBeFocused();
    await expect(numbers).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(numbers).toBeHidden();
  });

  test("follows the selected model", async ({ page, app }) => {
    setupChat(app, 30_000);
    app.on(SessionService.method.updateSession, () => ({}));
    await page.goto("/run/chat");
    await expect(ring(page)).toHaveAccessibleName("Context: 30K of 33K tokens");
    const pick = async (name: string) => {
      await page.locator("#run-model").click();
      const picker = page.getByRole("dialog", { name: "Choose model" });
      await picker.getByRole("tab", { name: "lab", exact: true }).click();
      await picker.locator("[data-model-option]", { hasText: name }).click();
      await expect(page.locator("#run-model")).toContainText(name);
    };
    await pick("Large");
    await expect(ring(page)).toHaveCount(0);
    await pick("Unknown");
    await expect(ring(page)).toHaveCount(0);
  });

  test("follows the Ollama context window setting", async ({ page, app }) => {
    setupChat(app, 30_000);
    app.on(PreferenceService.method.getEnvironment, () => ({}));
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: { connected: false },
    }));
    app.on(ProviderService.method.getOllamaConfig, () => ({
      config: { host: "", effectiveHost: "http://ollama.test" },
      contextWindow: OllamaContextWindow.LOW,
    }));
    app.on(
      ProviderService.method.setOllamaContextWindow,
      ({ contextWindow }) => {
        expect(contextWindow).toBe(OllamaContextWindow.HIGH);
        app.models = [ollamaModel("local", { contextLimit: 262_144 })];
        return { contextWindow };
      },
    );
    await page.goto("/run/chat");
    await expect(ring(page)).toBeVisible();
    await page.getByRole("button", { name: "Settings", exact: true }).click();
    await page.getByRole("button", { name: "Ollama", exact: true }).click();
    await page.getByLabel("Context window").selectOption("high");
    const save = page.getByRole("button", { name: "Save settings" });
    await save.click();
    await expect(save).toBeHidden();
    await page.getByRole("button", { name: "Back to chat" }).click();
    await expect(page.getByText("Hi there")).toBeVisible();
    await expect(ring(page)).toHaveCount(0);
  });
});

test.describe("context tooltip by touch", { tag: "@mobile" }, () => {
  test("a tap shows the numbers until a tap elsewhere or a few seconds pass", async ({
    page,
    app,
  }) => {
    setupChat(app, 30_000);
    await page.clock.install();
    await page.goto("/run/chat");
    const numbers = page.getByText("30K of 33K tokens", { exact: true });
    await ring(page).tap();
    await expect(numbers).toBeVisible();
    await page.getByText("Hi there").tap();
    await expect(numbers).toBeHidden({ timeout: 1_000 });

    await ring(page).tap();
    await expect(numbers).toBeVisible();
    await page.clock.runFor(2_000);
    await expect(numbers).toBeVisible();
    await page.clock.runFor(1_000);
    await expect(numbers).toBeHidden({ timeout: 500 });
  });

  test("a press and hold shows the numbers without a menu or selected text", async ({
    page,
    app,
  }) => {
    setupChat(app, 30_000);
    await page.clock.install();
    await page.goto("/run/chat");
    const bounds = await ring(page).boundingBox();
    if (!bounds) throw new Error("not visible");
    const session = await page.context().newCDPSession(page);
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
      ],
    });
    await page.clock.runFor(5_000);
    // Emulated touches don't raise the event that opens the browser's menu.
    const menuAllowed = await ring(page).evaluate((button) =>
      button.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      ),
    );
    expect(menuAllowed).toBe(false);
    const numbers = page.getByText("30K of 33K tokens", { exact: true });
    await expect(numbers).toBeVisible();
    expect(await page.evaluate(() => getSelection()?.toString())).toBe("");
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
    await expect(numbers).toBeVisible();
    await page.clock.runFor(3_000);
    await expect(numbers).toBeHidden({ timeout: 500 });
  });

  for (const width of [320, 390])
    test(`the numbers sit right above the ring at ${width}px`, async ({
      page,
      app,
    }) => {
      await page.setViewportSize({ width, height: 700 });
      setupChat(app, 30_000);
      await page.goto("/run/chat");
      const composer = page.locator("form");
      await composer.locator("textarea").fill("line\n".repeat(12));
      const before = await composer.boundingBox();
      await ring(page).tap();
      await expectAboveRing(page, "30K of 33K tokens");
      expect(await composer.boundingBox()).toEqual(before);
    });
});

test(
  "the context numbers and the ring's background fade together, only when motion is allowed",
  { tag: "@desktop" },
  async ({ page, app }) => {
    setupChat(app, 30_000);
    await page.goto("/run/chat");
    const numbers = page.getByText("30K of 33K tokens", { exact: true });
    await expect(numbers).toBeAttached();
    const closed = "rgba(0, 0, 0, 0)";
    for (const part of [numbers, ring(page)])
      await expect(part).toHaveCSS("transition-property", "none");
    await expect(ring(page)).toHaveCSS("background-color", closed);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    for (const part of [numbers, ring(page)])
      await expect(part).toHaveCSS("transition-duration", "0.12s");
    await ring(page).hover();
    await expect(numbers).toHaveCSS("opacity", "1");
    await expect(ring(page)).not.toHaveCSS("background-color", closed);
    await page.mouse.move(0, 0);
    await expect(numbers).toBeHidden();
    await expect(ring(page)).toHaveCSS("background-color", closed);
  },
);

test(
  "the context indicator stays clear of a long model name and thinking level",
  { tag: "@mobile" },
  async ({ page, app }) => {
    await page.setViewportSize({ width: 320, height: 700 });
    setupChat(app, 30_000);
    app.models = [
      ollamaModel("local", {
        name: "A local model with a very long name",
        contextLimit: 32_768,
        reasoning: {
          mandatory: true,
          supportedEfforts: ["high", "xhigh"],
          defaultEffort: "xhigh",
        },
      }),
    ];
    await page.goto("/run/chat");
    const thinking = page.getByRole("button", { name: /^Thinking level: / });
    await expect(thinking).toContainText("Extra High");
    const level = await thinking.boundingBox();
    const indicator = await ring(page).boundingBox();
    if (!level || !indicator) throw new Error("not visible");
    expect(level.x + level.width).toBeLessThanOrEqual(indicator.x);
  },
);
