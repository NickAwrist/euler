import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkBrowserTestConventions,
  checkGenericUiPrimitives,
  checkMarkdownLinks,
  checkProtoServicesRegistered,
  checkSafeStorageBoundary,
  checkUiRpcBoundary,
  checkUiTypesReexports,
} from "../scripts/check-conventions";

const tempDirs: string[] = [];

function createTempRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "euler-conventions-test-"));
  tempDirs.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("repository convention checks", () => {
  test("flags direct *Client imports from ui/lib/rpc outside ui/persist/", () => {
    const root = createTempRepo({
      "ui/components/Foo.tsx": `import { modelClient, withErrorMessage } from "../lib/rpc";\n`,
      "ui/persist/models.ts": `import { modelClient } from "../lib/rpc";\n`,
    });
    const issues = checkUiRpcBoundary(root);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("ui/components/Foo.tsx");
    expect(issues[0]).toContain("modelClient");
  });

  test("flags direct localStorage/sessionStorage calls outside ui/lib/safeStorage.ts", () => {
    const root = createTempRepo({
      "ui/hooks/useThing.ts": `const x = localStorage.getItem("k");\n`,
      "ui/persist/thinking.ts":
        "if (event.storageArea !== window.localStorage) return;\n",
      "ui/lib/safeStorage.ts": `localStorage.setItem("k", "v");\n`,
    });
    const issues = checkSafeStorageBoundary(root);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("ui/hooks/useThing.ts");
  });

  test("flags ui/types modules missing from ui/types/index.ts", () => {
    const root = createTempRepo({
      "ui/types/index.ts": `export type { Foo } from "./foo";\n`,
      "ui/types/foo.ts": "export type Foo = string;\n",
      "ui/types/bar.ts": "export type Bar = number;\n",
    });
    const issues = checkUiTypesReexports(root);
    expect(issues).toEqual([
      "ui/types/bar.ts: not re-exported by ui/types/index.ts.",
    ]);
  });

  test("flags domain imports inside generic UI primitives", () => {
    const root = createTempRepo({
      "ui/components/Button.tsx": `import { fetchSession } from "../persist/sessions";\n`,
      "ui/components/Modal.tsx": `import { useEffect } from "react";\n`,
    });
    const issues = checkGenericUiPrimitives(root);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("ui/components/Button.tsx");
  });

  test("flags raw /api/ routes and misplaced browser test extensions", () => {
    const root = createTempRepo({
      "tests/browser/bad.pw.ts": `await page.route("**/api/**", r => r.abort());\n`,
      "tests/browser/wrong.test.ts": `test("x", () => {});\n`,
      "tests/e2e/stray.pw.ts": `test("y", () => {});\n`,
      "tests/browser/good.pw.ts": "await mockRpc(page, []);\n",
    });
    const issues = checkBrowserTestConventions(root);
    expect(issues).toHaveLength(3);
    expect(issues.some((i) => i.includes("tests/browser/bad.pw.ts"))).toBe(
      true,
    );
    expect(issues.some((i) => i.includes("tests/browser/wrong.test.ts"))).toBe(
      true,
    );
    expect(issues.some((i) => i.includes("tests/e2e/stray.pw.ts"))).toBe(true);
  });

  test("flags proto services missing from src/rpc/routes.ts", () => {
    const root = createTempRepo({
      "proto/euler/v1/widget.proto":
        "service WidgetService {\n  rpc Ping(PingReq) returns (PingRes);\n}\n",
      "src/rpc/routes.ts":
        "export function registerServices(router: ConnectRouter) {}\n",
    });
    const issues = checkProtoServicesRegistered(root);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("WidgetService");
  });

  test("flags broken local markdown links while ignoring external URLs and code fences", () => {
    const root = createTempRepo({
      "README.md": [
        "See [ok](docs/ok.md) and [missing](docs/nope.md) and [web](https://example.com).",
        "```md",
        "[ignored](docs/fenced.md)",
        "```",
      ].join("\n"),
      "docs/ok.md": "# ok\n",
    });
    const issues = checkMarkdownLinks(root);
    expect(issues).toEqual(['README.md: broken local link "docs/nope.md".']);
  });
});
