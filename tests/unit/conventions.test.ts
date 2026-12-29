import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  checkBrowserTestConventions,
  checkGateConformance,
  checkGenericUiPrimitives,
  checkMarkdownLinks,
  checkProtoServicesRegistered,
  checkRegressionTestComments,
  checkSafeStorageBoundary,
  checkTestDeterminism,
  checkTestFilePlacement,
  checkUiRpcBoundary,
  checkUiTypesReexports,
} from "../../scripts/check-conventions";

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

  test("flags browser test anti-patterns and misplaced extensions", () => {
    const root = createTempRepo({
      "tests/browser/bad.pw.ts": [
        `import { test } from "@playwright/test";`,
        `await page.route("**/api/**", r => r.abort());`,
        "await browser.newPage();",
        `await page.screenshot({ path: "x.png" });`,
        `await page.goto("/dev/settings");`,
      ].join("\n"),
      "tests/browser/wrong.test.ts": `test("x", () => {});\n`,
      "tests/api/stray.pw.ts": `test("y", () => {});\n`,
      "tests/browser/good.pw.ts": [
        `import type { Page } from "@playwright/test";`,
        `import { expect, test } from "./support/test";`,
        `test("ok", { tag: "@desktop" }, async ({ page }: { page: Page }) => {`,
        `  await page.goto("/");`,
        "});",
      ].join("\n"),
      "tests/browser/regression/good.pw.ts": `import { expect, test } from "../support/test";\n`,
    });
    const issues = checkBrowserTestConventions(root);
    expect(issues.some((i) => i.includes("support/test"))).toBe(true);
    expect(issues.some((i) => i.includes("page.route"))).toBe(true);
    expect(issues.some((i) => i.includes("browser.newPage"))).toBe(true);
    expect(issues.some((i) => i.includes("page.screenshot"))).toBe(true);
    expect(issues.some((i) => i.includes("/dev/"))).toBe(true);
    expect(issues.some((i) => i.includes("tests/browser/wrong.test.ts"))).toBe(
      true,
    );
    expect(issues.some((i) => i.includes("tests/api/stray.pw.ts"))).toBe(true);
    expect(issues.some((i) => i.includes("good.pw.ts"))).toBe(false);
  });

  test("resolves the browser fixture import from the spec's own directory", () => {
    const root = createTempRepo({
      "tests/browser/regression/bad.pw.ts": `import { expect, test } from "./support/test";\n`,
      "tests/browser/escapes.pw.ts": `import { expect, test } from "../support/test";\n`,
      "tests/browser/regression/good.pw.ts": `import { expect, test } from "../support/test";\n`,
    });
    const issues = checkBrowserTestConventions(root);
    expect(issues).toHaveLength(2);
    expect(
      issues.some((i) => i.startsWith("tests/browser/regression/bad.pw.ts:")),
    ).toBe(true);
    expect(
      issues.some((i) => i.startsWith("tests/browser/escapes.pw.ts:")),
    ).toBe(true);
  });

  test.each([
    ["tests/regression/unit/demo.test.ts", "must live under"],
    ["tests/unit/sandbox/regression/demo.test.ts", "must live under"],
    ["tests/unit/regression/demo.spec.ts", "must end in"],
    ["tests/unit/demo.spec.tsx", "must end in"],
    ["tests/api/demo_test.ts", "must end in"],
  ])("rejects misplaced or misnamed test file %s", (path, reason) => {
    const root = createTempRepo({
      [path]: "// Late results overwrote a cancelled run.\n",
      "tests/unit/demo.test.ts": "",
      "tests/linux/regression/demo.test.ts": "",
      "tests/browser/regression/demo.pw.ts": "",
    });
    const issues = checkTestFilePlacement(root);
    expect(issues).toHaveLength(1);
    expect(issues[0]).toStartWith(`${path}: `);
    expect(issues[0]).toContain(reason);
  });

  test("flags regression tests that do not start with an incident comment", () => {
    const root = createTempRepo({
      "tests/unit/regression/line.test.ts": `// Late results overwrote a cancelled run.\ntest("x", () => {});\n`,
      "tests/browser/regression/block.pw.ts": `/**\n * The sidebar lost its scroll position.\n */\ntest("x", () => {});\n`,
      "tests/api/regression/missing.test.ts": `import { test } from "bun:test";\n// Too late.\n`,
      "tests/linux/regression/empty.test.ts": `//\ntest("x", () => {});\n`,
      "tests/unit/regression/rule.test.ts": `// ---\ntest("x", () => {});\n`,
      "tests/unit/regression/banner.test.ts":
        "// ---\n// Late results overwrote a cancelled run.\n",
      "tests/unit/ordinary.test.ts": `test("x", () => {});\n`,
    });
    const issues = checkRegressionTestComments(root);
    expect(issues).toHaveLength(3);
    expect(
      issues.some((i) => i.includes("tests/api/regression/missing.test.ts")),
    ).toBe(true);
    expect(
      issues.some((i) => i.includes("tests/linux/regression/empty.test.ts")),
    ).toBe(true);
    expect(
      issues.some((i) => i.includes("tests/unit/regression/rule.test.ts")),
    ).toBe(true);
  });

  test("flags non-deterministic patterns, global fetch/module mocks, and unawaited expects", () => {
    const root = createTempRepo({
      "tests/unit/bad.test.ts": [
        "await Bun.sleep(10);",
        "const t = Date.now();",
        "const d = new Date();",
        "const r = Math.random();",
        `const url = "http://127.0.0.1:5199";`,
        `spyOn(globalThis, "fetch");`,
        `mock.module("foo", () => ({}));`,
        "const rt = new AgentRuntime();",
        "expect(run()).rejects.toThrow();",
      ].join("\n"),
      "tests/api/bad.test.ts": `getDb().query("SELECT 1");\n`,
      "tests/browser/bad.pw.ts": [
        `import { expect, test } from "./support/test";`,
        "await page.waitForTimeout(100);",
        `expect(page.getByText("hi")).toBeVisible();`,
      ].join("\n"),
      "tests/unit/good.test.ts": [
        "// Comment mentioning Date.now() and Bun.sleep(10) is ignored.",
        "await expect(run()).rejects.toThrow();",
        "const fixed = new Date(Date.UTC(2026, 0, 1));",
      ].join("\n"),
      "tests/linux/sandbox/ok.test.ts": "await Bun.sleep(50);\n",
    });

    const issues = checkTestDeterminism(root);
    expect(issues.some((i) => i.includes("Bun.sleep"))).toBe(true);
    expect(issues.some((i) => i.includes("Date.now"))).toBe(true);
    expect(issues.some((i) => i.includes("new Date()"))).toBe(true);
    expect(issues.some((i) => i.includes("Math.random"))).toBe(true);
    expect(issues.some((i) => i.includes("hardcodes a TCP port"))).toBe(true);
    expect(issues.some((i) => i.includes("globalThis.fetch"))).toBe(true);
    expect(issues.some((i) => i.includes("mock.module"))).toBe(true);
    expect(issues.some((i) => i.includes("AgentRuntime"))).toBe(true);
    expect(issues.some((i) => i.includes("getDb()"))).toBe(true);
    expect(issues.some((i) => i.includes("waitForTimeout"))).toBe(true);
    expect(issues.filter((i) => i.includes("not awaited"))).toHaveLength(2);
    expect(issues.some((i) => i.includes("good.test.ts"))).toBe(false);
    expect(
      issues.some((i) => i.includes("tests/linux/sandbox/ok.test.ts")),
    ).toBe(false);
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

  test("accepts the real repository gate", () => {
    expect(checkGateConformance(join(import.meta.dir, "../.."))).toEqual([]);
  });

  test("accepts a read-only gate whose required steps are all defined", () => {
    const root = createTempRepo({
      "package.json": JSON.stringify({
        scripts: {
          check: "bun --no-env-file scripts/check.ts",
          "proto:check": "bun scripts/proto-check.ts",
          "arch:check": "bun scripts/check-conventions.ts",
          lint: "biome check .",
          typecheck: "tsc --noEmit",
          format: "biome check --write .",
          test: "bun test",
          build: "vite build",
        },
      }),
      "scripts/check.ts": `const STEPS = [\n  "proto:check",\n  "arch:check",\n  "lint",\n  "typecheck",\n  // "deadcode",\n  "test",\n  "build",\n] as const;\n`,
    });
    expect(checkGateConformance(root)).toEqual([]);
  });

  test("flags a gate that loads .env, drops required steps, mutates files, or runs non-portable steps", () => {
    const root = createTempRepo({
      "package.json": JSON.stringify({
        scripts: {
          check: "bun scripts/check.ts --write",
          "proto:check": "bun scripts/proto-check.ts",
          "arch:check": "bun scripts/check-conventions.ts",
          lint: 'biome check "--write" .',
          format: "biome check --write .",
          "proto:generate": "buf generate",
          build: "vite build",
          custom: "biome check --fix .",
          "perf:check": "node perf.mjs",
          "test:browser": "playwright test",
          "test:linux": "bun test tests/linux",
        },
      }),
      "scripts/check.ts": `const STEPS = ["proto:check", "arch:check", "lint", "typecheck", "build", "format", "proto:generate", "custom", "perf:check", "test:browser", "test:linux"] as const;\n`,
    });
    expect(checkGateConformance(root)).toEqual([
      'package.json: "check" must be "bun --no-env-file scripts/check.ts".',
      'package.json: "check" must be read-only; put fixes in "format".',
      'package.json: "lint" must be read-only; put fixes in "format".',
      'scripts/check.ts: missing required portable gate step "test".',
      'scripts/check.ts: step "lint" must stay read-only and not mutate tracked files.',
      'scripts/check.ts: step "typecheck" is not defined in package.json.',
      'scripts/check.ts: step "format" must stay read-only and not mutate tracked files.',
      'scripts/check.ts: step "proto:generate" must stay read-only and not mutate tracked files.',
      'scripts/check.ts: step "custom" must stay read-only and not mutate tracked files.',
      'scripts/check.ts: "perf:check" must stay out of the portable gate and run as its own command.',
      'scripts/check.ts: "test:browser" must stay out of the portable gate and run as its own command.',
      'scripts/check.ts: "test:linux" must stay out of the portable gate and run as its own command.',
    ]);
  });

  test("flags a gate whose steps cannot be read", () => {
    const root = createTempRepo({
      "package.json": JSON.stringify({
        scripts: { check: "bun --no-env-file scripts/check.ts" },
      }),
      "scripts/check.ts": "const STEPS = loadSteps();\n",
    });
    expect(checkGateConformance(root)).toEqual([
      "scripts/check.ts: no steps found in the STEPS array.",
    ]);
  });
});
