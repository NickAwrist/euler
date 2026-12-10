import { AttachmentService } from "../../src/gen/euler/v1/attachments_pb";
import { ProviderService } from "../../src/gen/euler/v1/providers_pb";
import {
  RpcFailure,
  chatSession,
  expect,
  message,
  sessionSummary,
  test,
} from "./support/test";

const TINY_PNG = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
    "base64",
  ),
);

function imageAttachment(index: number) {
  return {
    kind: {
      case: "image" as const,
      value: {
        id: `image-${index}`,
        name: `Image ${index}`,
        mimeType: "image/png",
        size: 100,
      },
    },
  };
}

test.describe("attachment image loading", { tag: "@desktop" }, () => {
  test.beforeEach(({ app }) => {
    app.on(ProviderService.method.getOllamaConfig, () => ({}));
  });

  test("defers loading until near viewport and reuses cached previews across navigation", async ({
    page,
    app,
  }) => {
    const requests: string[] = [];
    const history = Array.from({ length: 20 }, (_, index) =>
      message(index % 2 === 0 ? "user" : "assistant", `Message ${index}`, {
        attachments: [imageAttachment(index)],
      }),
    );

    app.sessions = [sessionSummary("images-1", { preview: "Image chat" })];
    app.chats.set(
      "images-1",
      chatSession("images-1", { model: "test", history }),
    );
    app.on(AttachmentService.method.getAttachmentData, ({ id }) => {
      requests.push(id);
      return { mimeType: "image/png", data: TINY_PNG };
    });

    await page.goto("/run/images-1");
    const lastImage = page.getByAltText("Image 19", { exact: true });
    await expect(lastImage).toBeVisible();
    expect(requests.length).toBeLessThan(8);
    expect(requests).not.toContain("image-0");

    // Navigating away unmounts previews; returning reuses the module cache without refetching.
    const countBeforeNav = requests.length;
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(lastImage).toHaveCount(0);
    await page
      .locator("#app-sidebar")
      .getByRole("button", { name: /Image chat/ })
      .click();
    await expect(lastImage).toBeVisible();
    expect(requests).toHaveLength(countBeforeNav);

    // Scrolling to the top unlocks stick-to-bottom and loads the earliest image on demand.
    await page.mouse.move(640, 300);
    await page.mouse.wheel(0, -1000);
    await expect(
      page.getByRole("button", { name: "Jump to latest" }),
    ).toBeVisible();
    await page
      .locator("[data-index]")
      .first()
      .evaluate((row) => {
        const scroller = row.closest(".overflow-y-auto");
        if (scroller) scroller.scrollTop = 0;
      });
    await expect(page.getByAltText("Image 0", { exact: true })).toBeVisible();
  });

  test("retries failed image loads without collapsing preview container height", async ({
    page,
    app,
  }) => {
    let fail = true;
    app.sessions = [sessionSummary("images-2", { preview: "Retry chat" })];
    app.chats.set(
      "images-2",
      chatSession("images-2", {
        model: "test",
        history: [
          message("assistant", "Generated image", {
            attachments: [imageAttachment(0)],
          }),
        ],
      }),
    );
    app.on(AttachmentService.method.getAttachmentData, () =>
      fail
        ? new RpcFailure("internal", "Unavailable", "INTERNAL_ERROR")
        : { mimeType: "image/png", data: TINY_PNG },
    );

    await page.goto("/run/images-2");
    const error = page.getByText("Failed to load Image 0", { exact: true });
    await expect(error).toBeVisible();
    const container = error.locator("../..");
    const beforeHeight = (await container.boundingBox())!.height;
    expect(beforeHeight).toBeGreaterThanOrEqual(180);

    fail = false;
    await error.locator("..").getByRole("button", { name: "Retry" }).click();
    const image = page.getByAltText("Image 0", { exact: true });
    await expect(image).toBeVisible();
    const afterHeight = (await image.locator("../..").boundingBox())!.height;
    expect(Math.abs(afterHeight - beforeHeight)).toBeLessThanOrEqual(2);
  });

  test("aborts in-flight transfers when navigating away from the chat", async ({
    page,
    app,
  }) => {
    app.sessions = [sessionSummary("images-3", { preview: "Abort chat" })];
    app.chats.set(
      "images-3",
      chatSession("images-3", {
        model: "test",
        history: [
          message("assistant", "Two images", {
            attachments: [imageAttachment(0), imageAttachment(1)],
          }),
        ],
      }),
    );
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window);
      window.fetch = Object.assign(
        (
          input: Parameters<typeof window.fetch>[0],
          init?: Parameters<typeof window.fetch>[1],
        ) => {
          if (!String(input).endsWith(".AttachmentService/GetAttachmentData")) {
            return originalFetch(input, init);
          }
          const root = document.documentElement;
          root.dataset.downloads = String(
            Number(root.dataset.downloads ?? 0) + 1,
          );
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                root.dataset.aborts = String(
                  Number(root.dataset.aborts ?? 0) + 1,
                );
                reject(init.signal?.reason);
              },
              { once: true },
            );
          });
        },
        window.fetch,
      );
    });

    await page.goto("/run/images-3");
    await expect(page.locator("html")).toHaveAttribute("data-downloads", "2");
    await page.getByRole("button", { name: "New chat", exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("data-aborts", "2");
  });
});
