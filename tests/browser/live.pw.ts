import { AgentService } from "../../src/gen/euler/v1/agent_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { fromProtoRule, toProtoRule } from "../../src/permissions/wire";
import type { ToolPermissionRule } from "../../src/schemas/toolPermissions";
import { FIXTURE_MODEL, expect, test } from "./support/test";

const ASK_ALL: ToolPermissionRule = {
  id: "66666666-6666-4666-8666-666666666666",
  tool: "*",
  action: "ask",
  condition: { kind: "any" },
};

test.describe("live fixture backend", { tag: ["@live", "@desktop"] }, () => {
  test.beforeEach(async ({ page, user, backend }) => {
    await backend.useInPage(page);
    const prefs = backend.client(PreferenceService, user);
    await prefs.updatePreferences({
      settings: { defaultModel: FIXTURE_MODEL },
    });
  });

  test("reload mid-turn resumes and displays an async subagent result", async ({
    page,
    user,
    backend,
  }) => {
    const gateName = `subagent-${user}`;

    await page.goto("/");
    const input = page.getByPlaceholder("Send a message...");
    await input.fill(`spawn-gated-agent:${gateName}`);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(
      page.getByText("Subagent started, working in background.", {
        exact: true,
      }),
    ).toBeVisible();
    await backend.waitForGate(gateName);

    // Reload while the subagent is still running and verify the UI reconnects cleanly.
    await page.reload();
    await expect(
      page.getByText("Subagent started, working in background.", {
        exact: true,
      }),
    ).toBeVisible();

    await backend.openGate(gateName);

    await expect(
      page.getByText("Final answer from subagent: 42", { exact: true }),
    ).toBeVisible();
    const agentRow = page.getByRole("button", {
      name: /Background Researcher.*Ready/,
    });
    await expect(agentRow).toBeVisible();
    await agentRow.click();

    const trace = page.getByRole("dialog", { name: "Background Researcher" });
    await expect(trace.getByText("Subagent findings: 42")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(trace).toHaveCount(0);
  });

  test("background job streams output, completes across reload, and cancels cleanly", async ({
    page,
    user,
    backend,
  }) => {
    const firstJob = `first-${user}`;
    const secondJob = `second-${user}`;

    await page.goto("/");
    const input = page.getByPlaceholder("Send a message...");
    await input.fill(`run-gated-job:${firstJob}`);
    await page.getByRole("button", { name: "Send message" }).click();

    await expect(
      page.getByText("Job started in background.", { exact: true }),
    ).toBeVisible();
    await backend.waitForJob(firstJob);
    await backend.jobStdout(firstJob, "JOB_STARTED\n");

    const inlineJob = page.getByRole("button", { name: /bash · running/ });
    await expect(inlineJob).toBeVisible();
    await inlineJob.click();

    const jobModal = page.getByRole("dialog", { name: "Job details" });
    await expect(jobModal.getByLabel("Job output")).toContainText(
      "JOB_STARTED",
    );
    await backend.jobStdout(firstJob, "JOB_PROGRESS\n");
    await expect(jobModal.getByLabel("Job output")).toContainText(
      "JOB_PROGRESS",
    );
    await page.keyboard.press("Escape");

    // Reload while the job finishes, then verify final output and completion turn.
    await backend.jobStdout(firstJob, "JOB_DONE\n");
    await backend.jobExit(firstJob, 0);
    await page.reload();
    await expect(
      page.getByText("The background job finished.", { exact: true }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Toggle artifacts" }).click();
    await page.getByRole("button", { name: "Jobs", exact: true }).click();
    await page
      .getByLabel("Jobs")
      .getByRole("button", { name: /bash · succeeded/ })
      .click();
    await expect(jobModal.getByLabel("Job output").locator("pre")).toHaveText(
      "JOB_STARTED\nJOB_PROGRESS\nJOB_DONE\n",
    );
    await page.keyboard.press("Escape");

    // Start a second background job and cancel it from the Jobs panel.
    await input.fill(`run-gated-job:${secondJob}`);
    await page.getByRole("button", { name: "Send message" }).click();
    await backend.waitForJob(secondJob);

    await page
      .getByLabel("Jobs")
      .getByRole("button", { name: "Cancel job", exact: true })
      .click();
    await backend.waitForJobCancelled(secondJob);
    await expect(
      page.getByLabel("Jobs").getByText("bash · cancelled", { exact: true }),
    ).toBeVisible();
  });

  test("tool approval survives reload, saves a matching rule, and auto-allows the repeat call", async ({
    page,
    user,
    backend,
  }) => {
    const command = "echo approved";
    const reply =
      "The script is running in the background. You can keep chatting.";
    const prefs = backend.client(PreferenceService, user);
    const agents = backend.client(AgentService, user);
    await prefs.putPermissionRule({ rule: toProtoRule(ASK_ALL) });

    const savedRules = async () =>
      (
        (await prefs.getPreferences({})).preferences?.toolPermissionRules ?? []
      ).map(fromProtoRule);

    await page.goto("/");
    const input = page.getByPlaceholder("Send a message...");
    await input.fill(`command:${command}`);
    await page.getByRole("button", { name: "Send message" }).click();

    const card = page
      .getByRole("region", { name: "Tool approvals" })
      .getByRole("article", { name: /wants to run bash/ });
    await expect(card.getByLabel("bash arguments")).toContainText(command);
    await expect(page).toHaveURL(/\/run\//);
    const sessionId = new URL(page.url()).pathname.split("/")[2]!;

    // Pending approvals are server-owned and survive a full reload.
    await page.reload();
    await expect(card).toBeVisible();
    expect((await agents.getRuntime({ sessionId })).approvals).toHaveLength(1);

    await card.getByRole("button", { name: "Allow matching calls" }).click();
    await expect(card).toHaveCount(0);
    await expect(page.getByText(reply, { exact: true })).toHaveCount(1);
    expect((await agents.getRuntime({ sessionId })).approvals).toEqual([]);
    expect(await savedRules()).toEqual([
      ASK_ALL,
      expect.objectContaining({
        tool: "bash",
        action: "allow",
        sessionId,
      }),
    ]);

    // Repeat identical command runs without asking again.
    await input.fill(`command:${command}`);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText(reply, { exact: true })).toHaveCount(2);
    await expect(card).toHaveCount(0);
  });
});
