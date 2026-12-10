import type { Page } from "@playwright/test";
import { McpServerService } from "../../src/gen/euler/v1/mcp_pb";
import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { SkillService } from "../../src/gen/euler/v1/skills_pb";
import {
  type MockApp,
  type SkillInit,
  T0,
  at,
  expect,
  test,
} from "./support/test";

const skill: SkillInit = {
  id: "skill-1",
  name: "storytelling",
  description: "Write short stories.",
  instructions: `# Storytelling\n\n${"Use three acts.\n".repeat(40)}`,
  userInvocable: true,
  disableModelInvocation: false,
  createdAt: at(T0),
  updatedAt: at(T0),
};

async function openSkill(page: Page, app: MockApp) {
  app.skills = [skill];
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  await page.goto("/customization/skills");
  await page.getByRole("button", { name: /\$storytelling/ }).click();
}

const instructions = (page: Page) =>
  page.getByRole("textbox", { name: "Instructions" });

test.describe("skills mobile", { tag: "@mobile" }, () => {
  test("the list and an open skill take turns on screen", async ({
    page,
    app,
  }) => {
    app.skills = [skill];
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
    await page.goto("/customization/skills");
    await expect(page.getByText("Select a skill")).toBeHidden();
    await page.getByRole("button", { name: /\$storytelling/ }).click();

    await expect(
      page.getByRole("button", { name: /\$storytelling/ }),
    ).toBeHidden();
    await expect(
      page.getByRole("heading", { name: "Edit: $storytelling" }),
    ).toBeVisible();
    // Save stays reachable above long instructions.
    await expect(page.getByRole("button", { name: "Save" })).toBeInViewport();

    await page
      .getByRole("button", { name: "Skills", exact: true })
      .last()
      .click();
    await expect(
      page.getByRole("button", { name: /\$storytelling/ }),
    ).toBeVisible();
    await expect(page.getByRole("heading", { name: /Edit:/ })).toBeHidden();
  });

  test("going back asks before discarding edits", async ({ page, app }) => {
    await openSkill(page, app);
    await instructions(page).fill("Open with dialogue.");
    const back = page
      .getByRole("button", { name: "Skills", exact: true })
      .last();

    await back.click();
    const dialog = page.getByRole("dialog", { name: "Discard changes?" });
    await expect(
      dialog.getByRole("list", { name: "Changed settings" }),
    ).toHaveText("Instructions");
    await dialog
      .getByRole("button", { name: "Keep editing", exact: true })
      .last()
      .click();
    await expect(instructions(page)).toHaveValue("Open with dialogue.");

    await back.click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(
      page.getByRole("button", { name: /\$storytelling/ }),
    ).toBeVisible();
  });
});

test(
  "leaving from another tab offers to save skill edits",
  { tag: "@desktop" },
  async ({ page, app }) => {
    app.on(McpServerService.method.listServers, () => ({ servers: [] }));
    app.on(PreferenceService.method.listPermissionTools, () => ({ tools: [] }));
    app.on(SkillService.method.updateSkill, (request) => ({
      skill: { ...skill, instructions: request.skill?.instructions },
    }));

    await openSkill(page, app);
    await instructions(page).fill("Open with dialogue.");

    await page.getByRole("button", { name: "Tools", exact: true }).click();
    await page.getByRole("button", { name: "Back to chat" }).click();
    const dialog = page.getByRole("dialog", { name: "Leave customization?" });
    await expect(dialog).toBeVisible();

    const saved = app.nextCall(SkillService.method.updateSkill);
    await dialog.getByRole("button", { name: "Save & leave" }).click();

    await expect(page).not.toHaveURL(/\/customization/);
    expect((await saved).skill).toMatchObject({
      instructions: "Open with dialogue.",
    });
  },
);
