import { Agent_Kind, Agent_Status } from "../../src/gen/euler/v1/agent_pb";
import { ActivationEnded_Outcome } from "../../src/gen/euler/v1/events_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { Message_Role } from "../../src/gen/euler/v1/sessions_pb";
import { Step_Kind, Step_Status } from "../../src/gen/euler/v1/steps_pb";
import {
  type MessageInit,
  T0,
  at,
  chatSession,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

test(
  "long thread virtualizes history, streams without yanking scroll, and preserves editor and view state",
  { tag: "@desktop" },
  async ({ page, app }) => {
    const steps = [
      {
        kind: Step_Kind.LLM_CALL,
        status: Step_Status.DONE,
        result: "Finished",
        thinking: "Reasoning for this reply",
      },
    ];
    const history: MessageInit[] = Array.from({ length: 300 }, (_, index) => {
      if (index % 2 === 0) return message("user", `Question ${index}`);
      return {
        role: Message_Role.ASSISTANT,
        content: `Reply ${index}\n\n${"A paragraph with **bold** and `inline code`.\n\n".repeat(4)}`,
        steps,
        versions:
          index === 1 ? [{ content: "Earlier reply version", steps }] : [],
      };
    });

    const mainAgent = {
      id: "main",
      sessionId: "long-1",
      kind: Agent_Kind.MAIN,
      title: "Main",
      status: Agent_Status.IDLE,
      model: "test",
      createdAt: at(T0),
    };

    app.sessions = [sessionSummary("long-1", { preview: "Long thread" })];
    app.chats.set("long-1", chatSession("long-1", { model: "test", history }));
    app.runtimes.set("long-1", { agents: [mainAgent], history });
    app.on(ProviderService.method.getOllamaConfig, () => ({}));

    await page.goto("/run/long-1");
    await app.events.waitForSubscribe();

    // Only messages near the viewport are mounted.
    await expect(page.getByText("Reply 299")).toBeVisible();
    await expect(page.getByText("Question 0", { exact: true })).toHaveCount(0);

    // Stream a reply via real events and append it to the transcript.
    app.events.push(
      {
        sessionId: "long-1",
        agentId: "main",
        payload: {
          case: "activationStarted",
          value: {
            activation: {
              id: "act-1",
              content: "Streaming reply",
              thinking: "",
              steps: [],
            },
          },
        },
      },
      {
        sessionId: "long-1",
        agentId: "main",
        payload: {
          case: "delta",
          value: {
            activationId: "act-1",
            contentDelta: "\n\nMore **streamed** text.",
            thinkingDelta: "",
          },
        },
      },
    );
    await expect(
      page.getByText("Streaming reply", { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText("More streamed text.", { exact: true }),
    ).toBeVisible();

    await app.events.waitForSubscribe();
    app.events.push(
      {
        sessionId: "long-1",
        agentId: "main",
        payload: {
          case: "transcriptAppended",
          value: {
            message: message(
              "assistant",
              "Streaming reply\n\nMore **streamed** text.",
            ),
          },
        },
      },
      {
        sessionId: "long-1",
        agentId: "main",
        payload: {
          case: "activationEnded",
          value: {
            activationId: "act-1",
            outcome: ActivationEnded_Outcome.DONE,
          },
        },
      },
    );
    const appended = page
      .locator('[data-index="300"]')
      .getByText("More streamed text.", { exact: true });
    await expect(appended).toBeInViewport();
    await expect(page.getByText("Question 0", { exact: true })).toHaveCount(0);

    const scrollTo = async (position: "top" | "bottom") => {
      if (position === "top") {
        await expect(async () => {
          await page.mouse.move(640, 300);
          await page.mouse.wheel(0, -1000);
          await expect(
            page.getByRole("button", { name: "Jump to latest" }),
          ).toBeVisible({ timeout: 500 });
        }).toPass();
      } else {
        await page.mouse.move(640, 300);
        await page.mouse.wheel(0, 1_000_000);
      }
      await page
        .locator("[data-index]")
        .first()
        .evaluate((row, target) => {
          const scroller = row.closest(".overflow-y-auto");
          if (!scroller) return;
          scroller.scrollTop = target === "top" ? 0 : scroller.scrollHeight;
        }, position);
    };

    // Scrolling to the top mounts Question 0 and keeps it in view during new streaming.
    await scrollTo("top");
    const firstQuestion = page.getByText("Question 0", { exact: true });
    await expect(firstQuestion).toBeInViewport();

    await app.events.waitForSubscribe();
    app.events.push(
      {
        sessionId: "long-1",
        agentId: "main",
        payload: {
          case: "activationStarted",
          value: {
            activation: {
              id: "act-2",
              content: "Second stream",
              thinking: "",
              steps: [],
            },
          },
        },
      },
      {
        sessionId: "long-1",
        agentId: "main",
        payload: {
          case: "delta",
          value: {
            activationId: "act-2",
            contentDelta: " chunk",
            thinkingDelta: "",
          },
        },
      },
    );
    await expect(page.getByText("Second stream chunk")).toBeAttached();
    await expect(firstQuestion).toBeInViewport();

    // End the activation so edit is enabled, then open an editor and scroll away & back.
    await app.events.waitForSubscribe();
    app.events.push({
      sessionId: "long-1",
      agentId: "main",
      payload: {
        case: "activationEnded",
        value: {
          activationId: "act-2",
          outcome: ActivationEnded_Outcome.DONE,
        },
      },
    });

    const firstRow = page.locator('[data-index="0"]');
    const editBtn = firstRow.getByRole("button", {
      name: "Edit message",
      exact: true,
    });
    await expect(editBtn).toBeEnabled();
    await firstRow.hover();
    await editBtn.click();
    const editor = firstRow.getByRole("textbox");
    await expect(editor).toHaveValue("Question 0");
    await editor.fill("Draft edit");

    // Open editor stays mounted and preserves draft while scrolled to the bottom.
    await scrollTo("bottom");
    await expect(appended).toBeInViewport();
    await expect(editor).toHaveValue("Draft edit");
    await scrollTo("top");
    await expect(editor).toBeInViewport();
    await expect(editor).toHaveValue("Draft edit");
    await firstRow.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(firstQuestion).toBeInViewport();

    // Selected reply version and expanded Thoughts survive virtualization unmount/remount.
    const secondRow = page.locator('[data-index="1"]');
    await secondRow.getByRole("button", { name: "Previous version" }).click();
    const earlierReply = secondRow.getByText("Earlier reply version", {
      exact: true,
    });
    await expect(earlierReply).toBeVisible();
    const thoughts = secondRow.getByRole("button", {
      name: "Thoughts",
      exact: true,
    });
    await thoughts.click();
    await expect(thoughts).toHaveAttribute("aria-expanded", "true");

    await scrollTo("bottom");
    await expect(appended).toBeInViewport();
    await expect(earlierReply).toHaveCount(0);

    await scrollTo("top");
    await expect(earlierReply).toBeVisible();
    await expect(thoughts).toHaveAttribute("aria-expanded", "true");
  },
);
