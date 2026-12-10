import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { DEFAULT_SYSTEM_PROMPT } from "../../src/prompts/systemPrompt";
import { expect, test } from "./support/test";

test.describe("system prompt and customization", { tag: "@desktop" }, () => {
  test.beforeEach(({ app }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({
      config: { host: "http://ollama.test" },
    }));
  });

  test("customize, save, and reset system prompt to default", async ({
    page,
  }) => {
    await page.goto("/customization");

    const prompt = page.getByLabel("System Prompt");
    const reset = page.getByRole("button", { name: "Reset to default" });
    const save = page.getByRole("button", { name: "Save changes" });
    await expect(prompt).toHaveValue(DEFAULT_SYSTEM_PROMPT);
    await expect(reset).toBeDisabled();
    await expect(save).toBeHidden();

    await prompt.fill("Be terse.");
    await expect(reset).toBeEnabled();
    await save.click();
    await expect(save).toBeHidden();
    await expect(prompt).toHaveValue("Be terse.");

    await page.getByRole("button", { name: "{{OS}}" }).click();
    await expect(prompt).toHaveValue("Be terse.{{OS}}");

    await reset.click();
    await expect(prompt).toHaveValue(DEFAULT_SYSTEM_PROMPT);
    await expect(reset).toBeDisabled();
    await expect(save).toBeEnabled();
  });

  test("customization layout, tab drafts, and server failures", async ({
    page,
    app,
    user,
  }) => {
    app.setDefaultPreferences({
      settings: { defaultModel: "saved-model", showDebugButton: true },
    });

    await page.goto("/customization");
    const prompt = page.getByLabel("System Prompt");
    const name = page.getByPlaceholder("Enter your name");
    const save = page.getByRole("button", {
      name: "Save changes",
      exact: true,
    });
    expect((await prompt.boundingBox())!.y).toBeLessThan(
      (await name.boundingBox())!.y,
    );

    await name.fill("Ada");
    await page
      .getByRole("navigation", { name: "Customization sections" })
      .getByRole("button", { name: "Skills", exact: true })
      .click();
    await expect(
      page.getByText("No skills yet.", { exact: false }),
    ).toBeVisible();
    await page.getByRole("button", { name: "New", exact: true }).click();
    const skillName = page.getByPlaceholder("release-notes");
    await skillName.fill("draft-skill");
    await expect(save).toBeVisible();

    await page
      .getByRole("button", { name: "Personalization", exact: true })
      .click();
    await expect(name).toHaveValue("Ada");
    await page
      .getByRole("navigation", { name: "Customization sections" })
      .getByRole("button", { name: "Skills", exact: true })
      .click();
    await expect(skillName).toHaveValue("draft-skill");
    await page
      .getByRole("button", { name: "Personalization", exact: true })
      .click();

    await save.click();
    await expect(save).toBeHidden();
    expect(app.prefs.get(user)?.settings).toMatchObject({
      name: "Ada",
      defaultModel: "saved-model",
      showDebugButton: true,
    });

    await name.fill("Unsaved");
    app.allowError("Could not save settings");
    app.fail(
      PreferenceService.method.updatePreferences,
      "internal",
      "Could not save settings",
      "INTERNAL_ERROR",
    );
    await page.getByRole("button", { name: "Back to chat" }).click();
    const dialog = page.getByRole("dialog", { name: "Leave customization?" });
    await dialog.getByRole("button", { name: "Save & leave" }).click();
    await expect(page.getByRole("alert")).toContainText(
      "Could not save settings",
    );
    await expect(dialog).toBeHidden();
    await expect(page).toHaveURL(/\/customization\/personalization$/);

    await page
      .locator("footer")
      .getByRole("button", { name: "Discard", exact: true })
      .click();
    await page
      .getByRole("button", { name: "Discard changes", exact: true })
      .click();
    await expect(name).toHaveValue("Ada");
    await expect(save).toBeHidden();
  });
});
