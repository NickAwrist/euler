import { PreferenceService } from "../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import { type MockApp, RpcFailure, expect, test } from "./support/test";

const authorizationUrl = "https://auth.example.test/authorize?state=abc";
const callbackUrl =
  "https://callback.example.test/auth/callback?code=c&state=abc";
const pictureUrl = "https://avatar.example.test/nick.png";
const pixel = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

function mockBaseSettings(app: MockApp) {
  app.on(ProviderService.method.getOllamaConfig, () => ({
    config: { host: "http://ollama.test" },
  }));
  app.on(PreferenceService.method.getEnvironment, () => ({
    ollamaHost: false,
  }));
}

test.describe("ChatGPT settings", { tag: "@desktop" }, () => {
  test.beforeEach(({ app }) => {
    mockBaseSettings(app);
  });

  test("ChatGPT sign-in, email reveal, and disconnect", async ({
    page,
    app,
  }) => {
    let connected = false;
    let statusLoads = 0;

    await page.addInitScript(() => {
      const opened: string[] = [];
      (window as unknown as { __openedUrls: string[] }).__openedUrls = opened;
      window.open = ((url?: string | URL) => {
        if (url) opened.push(String(url));
        return null;
      }) as typeof window.open;
    });

    await app.onHttp(pictureUrl, (route) =>
      route.fulfill({ contentType: "image/png", body: pixel }),
    );

    const status = () => ({
      connected,
      email: connected ? "nick@example.com" : undefined,
      name: connected ? "Nick Example" : undefined,
      picture: connected ? pictureUrl : undefined,
      planEnabled: connected,
    });

    app.on(ProviderService.method.startChatGptLogin, () => ({
      authorizationUrl,
    }));
    app.on(
      ProviderService.method.finishChatGptLogin,
      ({ callbackUrl: url }) => {
        if (!url.includes("code=")) {
          return new RpcFailure(
            "invalid_argument",
            "ChatGPT sign-in failed.",
            "INVALID_REQUEST",
          );
        }
        connected = true;
        return { status: status() };
      },
    );
    app.on(ProviderService.method.disconnectChatGpt, () => {
      connected = false;
      return { revoked: false };
    });
    app.on(ProviderService.method.getChatGptStatus, () => {
      statusLoads += 1;
      return { status: status() };
    });

    await page.goto("/settings/chatgpt");
    await expect(page.getByText("Not connected")).toBeVisible();
    const initialStatusLoads = statusLoads;

    await page.getByRole("button", { name: "Sign in with ChatGPT" }).click();
    await expect(
      page.getByRole("link", { name: "ChatGPT sign-in page" }),
    ).toHaveAttribute("href", authorizationUrl);
    expect(
      await page.evaluate(
        () => (window as unknown as { __openedUrls: string[] }).__openedUrls,
      ),
    ).toEqual([authorizationUrl]);

    const field = page.getByLabel("Callback URL");
    const connect = page.getByRole("button", { name: "Connect" });
    await expect(connect).toBeDisabled();
    await field.fill("https://callback.example.test/auth/callback");
    await connect.click();
    await expect(page.getByRole("alert")).toContainText("sign-in failed");

    await page.getByRole("button", { name: "Use another account" }).click();
    await expect(field).toHaveValue("");
    expect(
      app
        .calls(ProviderService.method.startChatGptLogin)
        .map((call) => call.newAccount),
    ).toEqual([false, true]);

    await field.fill(` ${callbackUrl} `);
    await field.press("Enter");
    await expect(page.getByText("Nick Example")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "View usage limits" }),
    ).toHaveAttribute("href", "https://chatgpt.com/settings/usage");
    await expect(page.locator(`img[src="${pictureUrl}"]`)).toBeVisible();

    const email = page.getByText("nick@example.com");
    const reveal = page.getByRole("button", { name: "Show email" });
    await expect(email).toHaveCSS("filter", "blur(5px)");
    await reveal.hover();
    await expect(email).toHaveCSS("filter", "none");
    await expect(
      page.getByRole("button", { name: "nick@example.com" }),
    ).toBeVisible();
    await page.mouse.move(0, 0);
    await expect(email).toHaveCSS("filter", "blur(5px)");
    await reveal.focus();
    await expect(email).toHaveCSS("filter", "none");

    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    await expect(email).toBeHidden();
    await page.getByRole("button", { name: "ChatGPT", exact: true }).click();
    expect(
      await page.evaluate(() => ({
        loading: document.body.innerText.includes("Loading..."),
        account: document.body.innerText.includes("Nick Example"),
      })),
    ).toEqual({ loading: false, account: true });
    expect(statusLoads).toBe(initialStatusLoads);

    await expect(email).toHaveCSS("filter", "blur(5px)");
    await reveal.focus();
    await page.keyboard.press("Tab");
    await expect(email).toHaveCSS("filter", "blur(5px)");
    expect(
      app.calls(ProviderService.method.finishChatGptLogin).at(-1)?.callbackUrl,
    ).toBe(callbackUrl);
    await expect(field).toBeHidden();
    expect(
      await page.evaluate(() =>
        JSON.stringify({ ...localStorage, ...sessionStorage }),
      ),
    ).not.toContain("code=c");

    await page.getByRole("button", { name: "Disconnect" }).click();
    await expect(page.getByText("Not connected")).toBeVisible();
    await expect(page.getByText("Nick Example")).toBeHidden();
    await expect(page.locator(`img[src="${pictureUrl}"]`)).toBeHidden();
    await expect(page.getByText("ChatGPT didn't confirm")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Sign in with ChatGPT" }),
    ).toBeVisible();

    await page.getByRole("button", { name: "Appearance", exact: true }).click();
    await page.getByRole("button", { name: "ChatGPT", exact: true }).click();
    await expect(page.getByText("Not connected")).toBeVisible();
    await expect(
      page.getByRole("link", { name: "View usage limits" }),
    ).toBeHidden();
    expect(statusLoads).toBe(initialStatusLoads);
  });

  test("ChatGPT account without name or working picture falls back cleanly", async ({
    page,
    app,
  }) => {
    const brokenPicture = "https://avatar.example.test/missing.png";
    app.allowError("status of 404");
    await app.onHttp(brokenPicture, (route) => route.fulfill({ status: 404 }));
    app.on(ProviderService.method.getChatGptStatus, () => ({
      status: {
        connected: true,
        email: "nick@example.com",
        picture: brokenPicture,
        planEnabled: true,
      },
    }));

    await page.goto("/settings/chatgpt");
    await expect(
      page.getByText("ChatGPT account", { exact: true }),
    ).toBeVisible();
    await expect(page.locator(`img[src="${brokenPicture}"]`)).toHaveCount(0);
    await expect(page.locator("svg.lucide-circle-user-round")).toBeVisible();
    await expect(page.getByText("nick@example.com")).toHaveCSS(
      "filter",
      "blur(5px)",
    );
  });
});
