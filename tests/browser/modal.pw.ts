import { DebugService } from "../../src/gen/euler/v1/debug_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import {
  chatSession,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

test.describe("modal", { tag: "@desktop" }, () => {
  test.beforeEach(({ app }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
  });

  test("uses showModal, dismisses on Escape and backdrop click, and restores focus", async ({
    page,
    app,
  }) => {
    app.setDefaultPreferences({ settings: { showDebugButton: true } });
    app.sessions = [sessionSummary("m1", { preview: "Modal chat" })];
    app.chats.set(
      "m1",
      chatSession("m1", {
        model: "test",
        history: [message("user", "Inspect modal behavior")],
      }),
    );
    app.on(DebugService.method.previewPrompt, () => ({
      systemPrompt: "You are a helpful assistant.",
    }));

    await page.goto("/run/m1");
    const trigger = page.getByRole("button", {
      name: "Debug inspector",
      exact: true,
    });
    await trigger.click();

    const dialog = page.getByRole("dialog", { name: "Debug", exact: true });
    await expect(dialog).toBeVisible();
    expect(
      await dialog.evaluate((el: HTMLDialogElement) => el.matches(":modal")),
    ).toBe(true);

    // Escape dismisses and restores focus to the trigger button.
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();

    // Backdrop click outside the centered surface dismisses and restores focus.
    await trigger.click();
    await expect(dialog).toBeVisible();
    await dialog.click({ position: { x: 10, y: 10 } });
    await expect(dialog).toBeHidden();
    await expect(trigger).toBeFocused();
  });

  test("applies initialFocusRef when opening Rename modal", async ({
    page,
    app,
  }) => {
    app.sessions = [sessionSummary("m1", { preview: "Modal chat" })];
    app.chats.set(
      "m1",
      chatSession("m1", {
        model: "test",
        history: [message("user", "Inspect modal behavior")],
      }),
    );

    await page.goto("/run/m1");
    await page.getByRole("button", { name: "Chat options" }).click();
    await page.getByRole("menuitem", { name: "Rename", exact: true }).click();

    const dialog = page.getByRole("dialog", { name: "Rename", exact: true });
    await expect(dialog).toBeVisible();
    expect(
      await dialog.evaluate((el: HTMLDialogElement) => el.matches(":modal")),
    ).toBe(true);
    await expect(page.getByLabel("Display name")).toBeFocused();

    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  });
});
