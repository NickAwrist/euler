import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { expect, test } from "./support/test";

test(
  "settings save: visible controls, dirty tabs, and discard warning",
  { tag: "@desktop" },
  async ({ page, app }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({
      config: { host: "http://ollama.test" },
    }));
    app.on(PreferenceService.method.getEnvironment, () => ({
      ollamaHost: false,
    }));
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: { connected: false },
    }));

    await page.goto("/settings/general");
    const save = page.getByRole("button", { name: "Save settings" });
    const footer = page.locator("footer");
    await expect(save).toBeHidden();

    await page.getByText("Developer tools", { exact: true }).click();
    await page.getByRole("switch", { name: "Display debug button" }).click();
    await expect(save).toBeInViewport();
    await expect(footer).toContainText("Unsaved changes in General");

    await page.getByRole("button", { name: "Ollama", exact: true }).click();
    await page.getByLabel("Context window").selectOption("high");
    await expect(footer).toContainText("Unsaved changes in General, Ollama");

    await footer.getByRole("button", { name: "Discard" }).click();
    const dialog = page.getByRole("dialog", { name: "Discard changes?" });
    const changes = dialog.getByRole("list", { name: "Changed settings" });
    await expect(changes.getByRole("listitem")).toHaveText([
      "Display debug buttonGeneral",
      "Ollama context windowOllama",
    ]);
    await expect(
      dialog.getByRole("button", { name: "Save & leave" }),
    ).toHaveCount(0);
    await dialog.getByRole("button", { name: "Keep editing" }).last().click();
    await expect(page.getByLabel("Context window")).toHaveValue("high");

    await footer.getByRole("button", { name: "Discard" }).click();
    await dialog.getByRole("button", { name: "Discard changes" }).click();
    await expect(dialog).toBeHidden();
    await expect(save).toBeHidden();
    await expect(page.getByLabel("Context window")).toHaveValue("low");

    await page.getByRole("button", { name: "General", exact: true }).click();
    await page.getByText("Developer tools", { exact: true }).click();
    await expect(
      page.getByRole("switch", { name: "Display debug button" }),
    ).not.toBeChecked();

    // The visible label toggles the switch.
    await page.locator("label[for=showDebugButton]").click();
    await save.click();
    await expect(save).toBeHidden();
    await expect(
      page.getByRole("switch", { name: "Display debug button" }),
    ).toBeChecked();
  },
);
