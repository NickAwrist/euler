import type { Locator, Page } from "@playwright/test";
import {
  AgentService,
  Agent_Kind,
  Agent_Status,
} from "../../src/gen/euler/v1/agent_pb";
import { ActivationEnded_Outcome } from "../../src/gen/euler/v1/events_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { Message_Role } from "../../src/gen/euler/v1/sessions_pb";
import { Step_Kind, Step_Status } from "../../src/gen/euler/v1/steps_pb";
import {
  type MessageInit,
  type MockApp,
  T0,
  at,
  chatSession,
  expect,
  message,
  ollamaModel,
  sessionSummary,
  test,
} from "./support/test";

const TRACE_STEPS = [
  {
    kind: Step_Kind.LLM_CALL,
    status: Step_Status.DONE,
    result: "Generated the requested example.",
    metrics: { promptTokens: 120, outputTokens: 48, tokensPerSecond: 76.7 },
  },
];

function initialHistory(): MessageInit[] {
  return [
    message("user", "Show me a greeting in a code block."),
    message("assistant", "```text\nhello world\n```", { steps: TRACE_STEPS }),
    message("user", "And a short Python example?"),
    message(
      "assistant",
      "Here's a binary search:\n\n```python\ndef binary_search(arr, target):\n    return -1\n```\n\nReturns `-1` when not found.",
      { steps: TRACE_STEPS },
    ),
    message("user", "What about a long command?"),
    message(
      "assistant",
      "```sh\ncurl --request GET https://example.com/api/messages --header 'Accept: application/json' --header 'X-Long-Header: 0123456789abcdef'\n```",
      { steps: TRACE_STEPS },
    ),
    message("user", "And an unlabeled code block?"),
    message(
      "assistant",
      "```\nUnlabeled code\nwith two lines\n```\n\nInline code like `hello world` stays in the text.",
    ),
  ];
}

function setupMessagesChat(app: MockApp) {
  let history = initialHistory();
  const mainAgent = {
    id: "main",
    sessionId: "msgs-1",
    kind: Agent_Kind.MAIN,
    title: "Main",
    status: Agent_Status.IDLE,
    model: "test",
    createdAt: at(T0),
  };

  app.models = [ollamaModel("test", { name: "Demo model", lab: "Test" })];
  app.sessions = [sessionSummary("msgs-1", { preview: "Messages chat" })];
  app.chats.set("msgs-1", chatSession("msgs-1", { model: "test", history }));
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(AgentService.method.getRuntime, () => ({
    agents: [mainAgent],
    history,
  }));
  app.on(AgentService.method.rewind, ({ position, content, versions }) => {
    if (versions.length > 0) {
      history = [
        ...history.slice(0, position + 1),
        {
          role: Message_Role.ASSISTANT,
          content: `Regenerated reply ${versions.length + 1}.`,
          versions: versions.map((v) => ({
            content: v.content,
            steps: v.steps,
            attachments: v.attachments,
          })),
        },
      ];
    } else {
      history = [...history.slice(0, position), message("user", content ?? "")];
    }
    return {};
  });
}

async function holdMessage(page: Page, bubble: Locator) {
  await bubble.evaluate((el) => el.scrollIntoView({ block: "center" }));
  const bounds = (await bubble.boundingBox())!;
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [
        { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 },
      ],
    });
    await expect(
      page.getByRole("dialog", { name: "Message actions", exact: true }),
    ).toBeVisible();
    await session.send("Input.dispatchTouchEvent", {
      type: "touchEnd",
      touchPoints: [],
    });
  } finally {
    await session.detach();
  }
}

test.describe("mobile message actions", { tag: "@mobile" }, () => {
  test("action sheet copies code and messages, opens trace, and edits user messages", async ({
    page,
    app,
  }) => {
    setupMessagesChat(app);
    await page.goto("/run/msgs-1");

    const lastReply = page.locator('[data-index="7"]');
    await lastReply.getByRole("button", { name: "More message actions" }).tap();
    const sheet = page.getByRole("dialog", {
      name: "Message actions",
      exact: true,
    });
    await expect(sheet.getByRole("button", { name: "View trace" })).toHaveCount(
      0,
    );
    await sheet
      .getByRole("button", { name: "Copy message", exact: true })
      .tap();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toContain(
      "Unlabeled code\nwith two lines",
    );
    await expect(sheet).toBeHidden();

    // Long code scrolls horizontally without overflowing the viewport.
    const longCode = page.locator('[data-index="5"] pre');
    await longCode.scrollIntoViewIfNeeded();
    expect(
      await longCode.evaluate(
        (element) => element.scrollWidth > element.clientWidth,
      ),
    ).toBe(true);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    // Code block copy and message action sheet on a traced reply.
    const firstReply = page.locator('[data-index="1"]');
    await firstReply.scrollIntoViewIfNeeded();
    await firstReply
      .getByRole("button", { name: "Copy code", exact: true })
      .tap();
    await expect(
      firstReply.getByRole("button", { name: "Copied", exact: true }),
    ).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
      "hello world",
    );
    await expect(
      firstReply.getByRole("button", { name: "Copy message", exact: true }),
    ).toHaveCount(0);

    await firstReply
      .getByRole("button", { name: "More message actions" })
      .tap();
    await expect(sheet).toBeVisible();
    await sheet.getByRole("button", { name: "View trace" }).tap();
    await expect(page.getByLabel("Execution metrics")).toBeVisible();
    await page.getByRole("button", { name: "Close steps viewer" }).tap();

    // Long-press a user message to open actions and edit it.
    const user = page.locator('[data-index="0"]');
    await holdMessage(page, user.locator(".user-message-hold"));
    await sheet.getByRole("button", { name: "Edit message" }).tap();
    await expect(user.getByRole("textbox")).toBeFocused();
    await user.getByRole("textbox").fill("Edited greeting");
    await user.getByRole("button", { name: "Send" }).tap();
    await page.getByRole("button", { name: "Continue", exact: true }).tap();
    await expect(user).toContainText("Edited greeting");
    await expect(page.locator("[data-index]")).toHaveCount(1);
  });

  test("dismisses on Escape, outside tap, and pointerdown; disables actions while busy and confirms regenerate", async ({
    page,
    app,
  }) => {
    setupMessagesChat(app);
    await page.goto("/run/msgs-1");
    await app.events.waitForSubscribe();

    // Scroll to the top so Message 0 and Message 1 are mounted and visible.
    await page
      .locator("[data-index]")
      .first()
      .evaluate((row) => {
        const scroller = row.closest(".overflow-y-auto");
        if (scroller) scroller.scrollTop = 0;
      });

    const userBubble = page
      .locator('[data-index="0"]')
      .locator(".user-message-hold");
    const more = page
      .locator('[data-index="1"]')
      .getByRole("button", { name: "More message actions" });
    const menu = page.getByRole("dialog", {
      name: "Message actions",
      exact: true,
    });

    await more.tap();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(more).toBeFocused();

    for (const point of [
      { x: 5, y: 100 },
      { x: 385, y: 100 },
    ]) {
      await more.tap();
      await expect(menu).toBeVisible();
      await page.touchscreen.tap(point.x, point.y);
      await expect(menu).toBeHidden();
    }

    // Pointer press outside dismisses even without a click event.
    await more.tap();
    await menu.dispatchEvent("pointerdown", {
      pointerType: "touch",
      clientX: 5,
      clientY: 100,
      bubbles: true,
    });
    await expect(menu).toBeHidden();

    // Active run disables Edit and Regenerate.
    app.events.push({
      sessionId: "msgs-1",
      agentId: "main",
      payload: {
        case: "activationStarted",
        value: {
          activation: { id: "busy-1", content: "", thinking: "", steps: [] },
        },
      },
    });
    await holdMessage(page, userBubble);
    await expect(
      menu.getByRole("button", { name: "Edit message", exact: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");

    await more.tap();
    await expect(
      menu.getByRole("button", { name: "Regenerate with Demo model" }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");

    app.events.push({
      sessionId: "msgs-1",
      agentId: "main",
      payload: {
        case: "activationEnded",
        value: {
          activationId: "busy-1",
          outcome: ActivationEnded_Outcome.DONE,
        },
      },
    });

    // Regenerating an earlier reply opens confirmation dialog.
    await more.tap();
    await menu
      .getByRole("button", { name: "Regenerate with Demo model" })
      .tap();
    await expect(
      page.getByRole("heading", { name: "Delete later messages?" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Cancel", exact: true }).tap();
    await expect(page.locator("[data-index]")).toHaveCount(8);

    // Cancelled touch gestures do not open the long-press action sheet.
    await page.clock.install({ time: T0 });
    for (const cancelEvent of ["pointermove", "pointercancel", "pointerup"]) {
      await userBubble.dispatchEvent("pointerdown", {
        pointerType: "touch",
        isPrimary: true,
        clientX: 50,
        clientY: 50,
      });
      await userBubble.dispatchEvent(cancelEvent, {
        pointerType: "touch",
        isPrimary: true,
        clientX: 90,
        clientY: 90,
      });
      await page.clock.runFor(600);
      await expect(menu).toBeHidden();
    }
  });
});

test(
  "desktop hover actions, trace, regenerate versions, and keyboard edit",
  { tag: "@desktop" },
  async ({ page, app }) => {
    setupMessagesChat(app);
    await page.goto("/run/msgs-1");
    await app.events.waitForSubscribe();

    // Regenerating the latest reply keeps the old one as a version without confirmation.
    const last = page.locator('[data-index="7"]');
    const original = "Inline code like hello world stays in the text.";
    await last.hover();
    await expect(
      last.getByRole("button", { name: "More message actions" }),
    ).toHaveCount(0);
    await last
      .getByRole("button", { name: "Regenerate with Demo model", exact: true })
      .click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(last).toContainText("Regenerated reply 2.");

    const versions = last.getByRole("group", { name: "Reply versions" });
    await expect(versions).toContainText("2/2");
    await versions.getByRole("button", { name: "Previous version" }).click();
    await expect(versions).toContainText("1/2");
    await expect(last).toContainText(original);
    await expect(
      versions.getByRole("button", { name: "Previous version" }),
    ).toBeDisabled();
    await versions.getByRole("button", { name: "Next version" }).click();
    await expect(last).toContainText("Regenerated reply 2.");

    // Scroll to top to inspect Message 0 and Message 1.
    await page
      .locator("[data-index]")
      .first()
      .evaluate((row) => {
        const scroller = row.closest(".overflow-y-auto");
        if (scroller) scroller.scrollTop = 0;
      });

    const reply = page.locator('[data-index="1"]');
    await reply.hover();
    await expect(
      reply.getByRole("button", { name: "Copy message", exact: true }),
    ).toHaveCount(1);
    await reply.getByRole("button", { name: "View trace" }).click();
    await expect(page.getByLabel("Execution metrics")).toBeVisible();
    await page.getByRole("button", { name: "Close steps viewer" }).click();

    const user = page.locator('[data-index="0"]');
    await user.hover();
    await expect(user.locator(".message-actions")).toHaveCSS("opacity", "1");
    const edit = user.getByRole("button", {
      name: "Edit message",
      exact: true,
    });
    await edit.focus();
    await page.keyboard.press("Enter");
    await expect(user.getByRole("textbox")).toBeFocused();
    await user.getByRole("textbox").fill("Unsaved draft");
    await user.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(user).toContainText("Show me a greeting in a code block.");

    await edit.click();
    await expect(user.getByRole("textbox")).toHaveValue(
      "Show me a greeting in a code block.",
    );
    await user.getByRole("textbox").fill("   ");
    await expect(
      user.getByRole("button", { name: "Send", exact: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(user.getByRole("textbox")).toHaveCount(0);

    // Busy state disables Edit.
    app.events.push({
      sessionId: "msgs-1",
      agentId: "main",
      payload: {
        case: "activationStarted",
        value: {
          activation: { id: "busy-2", content: "", thinking: "", steps: [] },
        },
      },
    });
    await expect(edit).toBeDisabled();
  },
);
