import { FeatureId } from "../../src/gen/euler/v1/features_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../src/gen/euler/v1/sessions_pb";
import {
  T0,
  at,
  chatFeatures,
  chatSession,
  expect,
  test,
} from "./support/test";

test.describe("welcome", { tag: "@desktop" }, () => {
  test.beforeEach(({ app }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
  });

  test("keeps questions stable while typing and rotates without repeats", async ({
    page,
    app,
  }) => {
    const expiresAt = at(T0 + 3_600_000);
    app.on(SessionService.method.createSession, () => {
      app.chats.set("eph-1", chatSession("eph-1", { expiresAt }));
      return { id: "eph-1", expiresAt };
    });
    app.on(SessionService.method.deleteSession, () => ({}));

    await page.goto("/");
    const heading = page.getByRole("heading", { level: 2 });
    const composer = page.getByPlaceholder("Send a message...");
    await expect(heading).toHaveText("What are we working on today?");

    await composer.fill("Help me understand this");
    await expect(heading).toHaveText("What are we working on today?");

    // Opening a fresh empty chat remounts WelcomeHome and rotates the question.
    await page.getByRole("button", { name: "Start an ephemeral chat" }).click();
    await expect(heading).not.toHaveText("What are we working on today?");
    const rotated = await heading.textContent();
    await composer.fill("Another draft");
    await expect(heading).toHaveText(rotated!);

    // Returning to New chat rotates again without repeating the previous question.
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(heading).not.toHaveText(rotated!);
  });

  test("personalizes with first name styling and shows ephemeral notice", async ({
    page,
    app,
    user,
  }) => {
    const expiresAt = at(T0 + 3_600_000);
    app.setDefaultPreferences({ settings: { name: "Nick Wrist" } });
    app.on(SessionService.method.createSession, () => {
      app.chats.set("eph-1", chatSession("eph-1", { expiresAt }));
      return { id: "eph-1", expiresAt };
    });
    await page.addInitScript(() => {
      sessionStorage.setItem(
        "euler:welcomeQuestion",
        "What are we working on today?",
      );
      Object.defineProperty(Math, "random", { value: () => 0 });
    });

    await page.goto("/");
    const heading = page.getByRole("heading", { level: 2 });
    await expect(heading).toHaveText("What's on your mind, Nick?");
    await expect(heading).not.toContainText("Wrist");
    await expect(page.locator(".welcome-name")).toHaveCSS(
      "font-style",
      "italic",
    );
    await expect(page.locator(".welcome-name")).toHaveCSS("font-weight", "400");

    const titleBounds = (await heading.boundingBox())!;
    const inputBounds = (await page
      .getByPlaceholder("Send a message...")
      .boundingBox())!;
    expect(titleBounds.y + titleBounds.height).toBeLessThan(inputBounds.y);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
    ).toBe(true);

    await page.getByRole("button", { name: "Start an ephemeral chat" }).click();
    await expect(
      page.getByText(
        "This chat, its messages, and its files are deleted when it expires.",
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Start an ephemeral chat" }),
    ).toHaveCount(0);

    // Clearing the user's name removes personalization.
    app.prefs.delete(user);
    app.setDefaultPreferences({ settings: { name: "" } });
    await page.goto("/");
    await expect(heading).toHaveText("What's on your mind?");
  });

  test("hint names only what the running features offer", async ({
    page,
    app,
  }) => {
    const hint = page.getByText(/^Type [/$]/);

    await page.goto("/");
    await expect(hint).toHaveText("Type / for commands or $ to use a skill.");

    app.features = chatFeatures.filter(
      (feature) => feature.id === FeatureId.SKILLS,
    );
    await page.reload();
    await expect(hint).toHaveText("Type $ to use a skill.");

    // MCP tools are offered under "/" too.
    app.features = [
      {
        id: FeatureId.MCP,
        label: "MCP servers",
        toggleable: false,
        enabled: true,
      },
    ];
    await page.reload();
    await expect(hint).toHaveText("Type / for commands.");

    app.features = [];
    await page.reload();
    await expect(page.getByRole("heading", { level: 2 })).toBeVisible();
    await expect(hint).toHaveCount(0);
  });
});
