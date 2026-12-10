import { describe, expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import { getFavicon } from "../../src/favicons/faviconService";
import { net } from "../support/net";
import { unique } from "../support/users";

function resolveTo(addresses: Record<string, string>) {
  spyOn(dns, "lookup").mockImplementation((async (hostname: string) => {
    const address = addresses[hostname];
    if (!address) throw new Error(`ENOTFOUND ${hostname}`);
    return [{ address, family: address.includes(":") ? 6 : 4 }];
  }) as unknown as typeof dns.lookup);
}

const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const image = (contentType = "image/png") =>
  new Response(png, { headers: { "Content-Type": contentType } });

describe("favicon fetching", () => {
  test("never requests hosts that resolve to private addresses", async () => {
    const host = `${unique("intranet")}.test`;
    resolveTo({ [host]: "10.0.0.5" });
    const urls: string[] = [];
    net.on(
      (url) => url.hostname === host,
      (req) => {
        urls.push(req.url.href);
        return image();
      },
    );
    expect(await getFavicon(host)).toBeNull();
    expect(urls).toEqual([]);
  });

  test("stops redirects that lead to a private address", async () => {
    const host = `${unique("redirect")}.test`;
    resolveTo({ [host]: "93.184.216.34" });
    const urls: string[] = [];
    net.on(`https://${host}/favicon.ico`, (req) => {
      urls.push(req.url.href);
      return new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1/favicon.ico" },
      });
    });
    net.on(`https://${host}/`, (req) => {
      urls.push(req.url.href);
      return new Response("<html></html>", { status: 404 });
    });

    expect(await getFavicon(host)).toBeNull();
    expect(urls).toEqual([`https://${host}/favicon.ico`, `https://${host}/`]);
  });

  test("falls back to the icon declared in the page and rejects non-images", async () => {
    const host = `${unique("site")}.test`;
    const cdn = `cdn.${host}`;
    resolveTo({
      [host]: "93.184.216.34",
      [cdn]: "93.184.216.35",
    });
    const urls: string[] = [];
    net.on(`https://${host}/favicon.ico`, (req) => {
      urls.push(req.url.href);
      return new Response("<html>not found</html>", {
        headers: { "Content-Type": "text/html" },
      });
    });
    net.on(`https://${host}/`, (req) => {
      urls.push(req.url.href);
      return new Response(
        `<html><head><link rel="Shortcut Icon" href="//${cdn}/icon.png"></head></html>`,
        { headers: { "Content-Type": "text/html" } },
      );
    });
    net.on(`https://${cdn}/icon.png`, (req) => {
      urls.push(req.url.href);
      return image();
    });

    expect(await getFavicon(host)).toEqual({
      contentType: "image/png",
      body: png,
    });
    expect(urls).toEqual([
      `https://${host}/favicon.ico`,
      `https://${host}/`,
      `https://${cdn}/icon.png`,
    ]);
  });

  test("shares one lookup between concurrent requests for a host", async () => {
    const host = `${unique("shared")}.test`;
    resolveTo({ [host]: "93.184.216.34" });
    let fetchCount = 0;
    net.on(`https://${host}/favicon.ico`, () => {
      fetchCount += 1;
      return image("image/x-icon");
    });

    const [first, second] = await Promise.all([
      getFavicon(host),
      getFavicon(host),
    ]);
    expect(first?.contentType).toBe("image/x-icon");
    expect(second).toBe(first);
    expect(fetchCount).toBe(1);
  });
});
