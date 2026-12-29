#!/usr/bin/env bun
/**
 * Executable architecture and repository checks run by `bun run arch:check`.
 * Replaces unstructured prose rules with automated verification.
 */
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { checkIosIcons } from "./ios-icons";

const DEFAULT_ROOT = resolve(import.meta.dir, "..");

const GENERIC_UI_PRIMITIVES = new Set([
  "ui/components/AnchoredPopover.tsx",
  "ui/components/Button.tsx",
  "ui/components/ErrorBoundary.tsx",
  "ui/components/ErrorNotice.tsx",
  "ui/components/FloatingOptionsMenu.tsx",
  "ui/components/HighlightedCode.tsx",
  "ui/components/IconButton.tsx",
  "ui/components/Modal.tsx",
  "ui/components/PageTabRail.tsx",
  "ui/components/RefreshButton.tsx",
  "ui/components/SegmentedControl.tsx",
]);

function walkFiles(
  dir: string,
  predicate: (relPath: string) => boolean,
  root = dir,
): string[] {
  if (!existsSync(dir)) return [];
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name === "dist" ||
      entry.name === ".cache" ||
      entry.name === ".build"
    ) {
      continue;
    }
    const full = join(dir, entry.name);
    const rel = relative(root, full).replaceAll("\\", "/");
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, predicate, root));
    } else if (entry.isFile() && predicate(rel)) {
      results.push(rel);
    }
  }
  return results;
}

/** UI components and hooks must call domain operations in ui/persist/, not *Client from ui/lib/rpc. */
export function checkUiRpcBoundary(repoRoot: string): string[] {
  const issues: string[] = [];
  const files = walkFiles(
    join(repoRoot, "ui"),
    (rel) => /\.(ts|tsx)$/.test(rel),
    repoRoot,
  );
  const rpcImportPattern =
    /import\s+(?!type\b)\{([^}]+)\}\s+from\s+["'][^"']*\/lib\/rpc["']/g;
  for (const rel of files) {
    if (rel.startsWith("ui/persist/") || rel === "ui/lib/rpc.ts") continue;
    const content = readFileSync(join(repoRoot, rel), "utf8");
    for (const match of content.matchAll(rpcImportPattern)) {
      const specifiers = match[1] ?? "";
      const clients = specifiers
        .split(",")
        .map(
          (part) =>
            part
              .trim()
              .replace(/^type\s+/, "")
              .split(/\s+as\s+/)[0],
        )
        .filter((name): name is string =>
          Boolean(name && /Client$/.test(name)),
        );
      if (clients.length > 0) {
        issues.push(
          `${rel}: imports ${clients.join(", ")} from ui/lib/rpc directly; move the RPC call into ui/persist/.`,
        );
      }
    }
  }
  return issues;
}

/** Browser storage calls must go through ui/lib/safeStorage.ts. */
export function checkSafeStorageBoundary(repoRoot: string): string[] {
  const issues: string[] = [];
  const files = walkFiles(
    join(repoRoot, "ui"),
    (rel) => /\.(ts|tsx)$/.test(rel),
    repoRoot,
  );
  const storageCallPattern =
    /\b(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem|clear|key)\s*\(/;
  for (const rel of files) {
    if (rel === "ui/lib/safeStorage.ts") continue;
    const content = readFileSync(join(repoRoot, rel), "utf8");
    if (storageCallPattern.test(content)) {
      issues.push(
        `${rel}: calls localStorage/sessionStorage directly; use ui/lib/safeStorage.ts.`,
      );
    }
  }
  return issues;
}

/** Every shared type file in ui/types/ must be re-exported by ui/types/index.ts. */
export function checkUiTypesReexports(repoRoot: string): string[] {
  const typesDir = join(repoRoot, "ui/types");
  const indexPath = join(typesDir, "index.ts");
  if (!existsSync(indexPath)) return [];
  const indexContent = readFileSync(indexPath, "utf8");
  const exportedModules = new Set<string>();
  for (const match of indexContent.matchAll(/from\s+["']\.\/([^"']+)["']/g)) {
    const name = match[1]?.replace(/\.ts$/, "");
    if (name) exportedModules.add(name);
  }
  const issues: string[] = [];
  for (const entry of readdirSync(typesDir)) {
    if (!entry.endsWith(".ts") || entry === "index.ts") continue;
    const mod = entry.replace(/\.ts$/, "");
    if (!exportedModules.has(mod)) {
      issues.push(`ui/types/${entry}: not re-exported by ui/types/index.ts.`);
    }
  }
  return issues;
}

/** Generic UI primitives stay independent of domain persist/run/gen layers. */
export function checkGenericUiPrimitives(repoRoot: string): string[] {
  const issues: string[] = [];
  const forbiddenImport =
    /from\s+["'][^"']*(?:\/persist\/|\/hooks\/run\/|\/src\/gen\/)[^"']*["']/;
  for (const rel of GENERIC_UI_PRIMITIVES) {
    const full = join(repoRoot, rel);
    if (!existsSync(full)) continue;
    const content = readFileSync(full, "utf8");
    if (forbiddenImport.test(content)) {
      issues.push(
        `${rel}: generic UI primitive imports domain persist/run/gen code; keep domain dependencies in domain components.`,
      );
    }
  }
  return issues;
}

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, (_m, prefix: string) => prefix);
}

/** Browser specs must live under tests/browser/, import support/test, and avoid raw Playwright footguns. */
export function checkBrowserTestConventions(repoRoot: string): string[] {
  const issues: string[] = [];
  const allTestFiles = walkFiles(
    join(repoRoot, "tests"),
    (rel) => /\.(ts|tsx)$/.test(rel),
    repoRoot,
  );

  const supportModule = join(repoRoot, "tests/browser/support/test");
  const relativeImportPattern = /from\s+["'](\.[^"']+)["']/g;
  const directPlaywrightRuntimeImport =
    /import\s+(?!type\b)[^;\n]*from\s+["']@playwright\/test["']/;
  const rawRoutePattern = /\bpage\.route\s*\(/;
  const newPagePattern = /\bbrowser\.newPage\s*\(/;
  const screenshotPattern = /\bpage\.screenshot\s*\(/;
  const devRoutePattern = /["'`]\/dev\//;

  for (const rel of allTestFiles) {
    if (rel.startsWith("tests/browser/")) {
      if (rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) {
        issues.push(
          `${rel}: browser tests must end in .pw.ts so bun test does not run them.`,
        );
      }
      if (rel.endsWith(".pw.ts")) {
        const content = stripComments(
          readFileSync(join(repoRoot, rel), "utf8"),
        );
        const specDir = dirname(join(repoRoot, rel));
        const importsSupport = [
          ...content.matchAll(relativeImportPattern),
        ].some((match) => resolve(specDir, match[1]!) === supportModule);
        if (!importsSupport) {
          issues.push(
            `${rel}: browser specs must import { test, expect } from tests/browser/support/test.`,
          );
        }
        if (directPlaywrightRuntimeImport.test(content)) {
          issues.push(
            `${rel}: imports runtime values from "@playwright/test"; use tests/browser/support/test.`,
          );
        }
        if (rawRoutePattern.test(content)) {
          issues.push(
            `${rel}: calls page.route() directly; use app.on(), app.onHttp(), or backend.useInPage().`,
          );
        }
        if (newPagePattern.test(content)) {
          issues.push(
            `${rel}: calls browser.newPage(); use the Playwright page fixture or separate tests.`,
          );
        }
        if (screenshotPattern.test(content)) {
          issues.push(
            `${rel}: calls page.screenshot(); Playwright captures screenshots on failure automatically.`,
          );
        }
        if (devRoutePattern.test(content)) {
          issues.push(
            `${rel}: navigates to a /dev/ route; test the real app routes with MockApp.`,
          );
        }
      }
    } else if (rel.endsWith(".pw.ts")) {
      issues.push(
        `${rel}: Playwright .pw.ts files must live under tests/browser/.`,
      );
    }
  }
  return issues;
}

/** Test files must use the suffixes and regression directories that the other test checks cover. */
export function checkTestFilePlacement(repoRoot: string): string[] {
  const issues: string[] = [];
  const files = walkFiles(join(repoRoot, "tests"), () => true, repoRoot);
  for (const rel of files) {
    if (/(?:[._]spec|_test)\.tsx?$/.test(rel)) {
      issues.push(
        `${rel}: test files must end in .test.ts or .test.tsx, or .pw.ts for browser specs.`,
      );
    }
    if (
      rel.includes("/regression/") &&
      !/^tests\/(?:unit|api|linux|browser)\/regression\//.test(rel)
    ) {
      issues.push(
        `${rel}: regression tests must live under tests/<category>/regression/, where the category is unit, api, linux, or browser.`,
      );
    }
  }
  return issues;
}

/** Regression tests must open with a comment recording the incident they lock down. */
export function checkRegressionTestComments(repoRoot: string): string[] {
  const files = walkFiles(
    join(repoRoot, "tests"),
    (rel) => /^tests\/[^/]+\/regression\/.+\.(?:test\.tsx?|pw\.ts)$/.test(rel),
    repoRoot,
  );
  const leadingComments = /^(?:\s*(?:\/\/[^\n]*|\/\*[\s\S]*?\*\/))*/;
  return files
    .filter((rel) => {
      const content = readFileSync(join(repoRoot, rel), "utf8");
      return !/\p{L}/u.test(content.match(leadingComments)?.[0] ?? "");
    })
    .map(
      (rel) =>
        `${rel}: regression tests must start with a comment explaining what broke, why, and what invariant the test protects.`,
    );
}

const ASYNC_EXPECT_MATCHER =
  /\.(?:rejects|resolves)\b|\.(?:toBeVisible|toBeHidden|toHaveText|toContainText|toHaveCount|toHaveURL|toHaveValue|toHaveAttribute|toBeEnabled|toBeDisabled|toBeChecked|toBeFocused)\s*\(/;

function findUnawaitedExpects(content: string): number[] {
  const lines: number[] = [];
  const pattern = /(^|[^\w$.])expect(?:\.poll)?\s*\(/gm;
  for (const match of content.matchAll(pattern)) {
    const start = (match.index ?? 0) + (match[1]?.length ?? 0);
    const before = content.slice(Math.max(0, start - 24), start);
    if (/(?:await|return)\s+$/.test(before)) continue;
    // Scan the statement until `;` or newline-terminated expression boundary.
    const rest = content.slice(start);
    const semiIdx = rest.indexOf(";");
    const stmt = semiIdx === -1 ? rest.slice(0, 300) : rest.slice(0, semiIdx);
    if (ASYNC_EXPECT_MATCHER.test(stmt)) {
      const lineNumber = content.slice(0, start).split("\n").length;
      lines.push(lineNumber);
    }
  }
  return lines;
}

/** Enforces deterministic test practices across unit, API, Linux, and browser specs. */
export function checkTestDeterminism(repoRoot: string): string[] {
  const issues: string[] = [];
  const files = walkFiles(
    join(repoRoot, "tests"),
    (rel) =>
      rel.endsWith(".test.ts") ||
      rel.endsWith(".test.tsx") ||
      rel.endsWith(".pw.ts"),
    repoRoot,
  );

  for (const rel of files) {
    if (
      rel.startsWith("tests/support/") ||
      rel.startsWith("tests/fixture-server/") ||
      rel === "tests/unit/conventions.test.ts"
    ) {
      continue;
    }

    const raw = readFileSync(join(repoRoot, rel), "utf8");
    const content = stripComments(raw);
    const isLinuxSandbox = rel.startsWith("tests/linux/sandbox/");

    if (!isLinuxSandbox && /\bBun\.sleep\s*\(/.test(content)) {
      issues.push(
        `${rel}: uses Bun.sleep(); synchronize with gate(), until(), or events instead.`,
      );
    }
    if (/\bwaitForTimeout\s*\(/.test(content)) {
      issues.push(
        `${rel}: uses waitForTimeout(); use web-first assertions or page.clock instead.`,
      );
    }
    if (/\bDate\.now\s*\(/.test(content)) {
      issues.push(`${rel}: uses Date.now(); use a fixed timestamp such as T0.`);
    }
    if (/\bnew\s+Date\s*\(\s*\)/.test(content)) {
      issues.push(
        `${rel}: uses bare new Date(); pass a fixed timestamp such as T0.`,
      );
    }
    if (/\bMath\.random\s*\(/.test(content)) {
      issues.push(
        `${rel}: uses Math.random(); use deterministic inputs or unique().`,
      );
    }
    if (
      /\b(?:127\.0\.0\.1|localhost):\d{3,}\b/.test(content) ||
      /\bport:\s*\d{3,}\b/.test(content) ||
      /\.listen\(\s*\d{3,}\b/.test(content)
    ) {
      issues.push(
        `${rel}: hardcodes a TCP port; use port 0 (startTestServer) or relative URLs.`,
      );
    }
    if (
      /\bspyOn\s*\(\s*globalThis\s*,\s*["']fetch["']/.test(content) ||
      /\bglobalThis\.fetch\s*=/.test(content)
    ) {
      issues.push(
        `${rel}: mutates or spies on globalThis.fetch; use net.on() from tests/support/net.ts.`,
      );
    }
    if (/\bmock\.module\s*\(/.test(content)) {
      issues.push(
        `${rel}: uses mock.module(); inject dependencies or use net/useFakeSandbox instead.`,
      );
    }
    if (/\bnew\s+AgentRuntime\s*\(/.test(content)) {
      issues.push(
        `${rel}: constructs AgentRuntime directly; use createRuntime() from tests/support/runtime.ts.`,
      );
    }
    if (rel.startsWith("tests/api/") && /\bgetDb\s*\(/.test(content)) {
      issues.push(
        `${rel}: calls getDb() inside tests/api/; drive state through RPC APIs.`,
      );
    }
    for (const line of findUnawaitedExpects(content)) {
      issues.push(`${rel}:${line}: async expect() matcher is not awaited.`);
    }
  }

  return issues;
}

type PlaywrightSpec = {
  title: string;
  file?: string;
  line?: number;
  tags?: string[];
};

type PlaywrightSuite = {
  title?: string;
  file?: string;
  specs?: PlaywrightSpec[];
  suites?: PlaywrightSuite[];
};

function collectPlaywrightSpecs(
  suite: PlaywrightSuite,
  ancestors: string[] = [],
): Array<{ title: string; file: string; line: number; tags: string[] }> {
  const nextAncestors =
    suite.title && suite.title !== suite.file
      ? [...ancestors, suite.title]
      : ancestors;
  const results: Array<{
    title: string;
    file: string;
    line: number;
    tags: string[];
  }> = [];
  for (const spec of suite.specs ?? []) {
    const fullTitle = [...nextAncestors, spec.title].join(" ").trim();
    results.push({
      title: fullTitle,
      file: spec.file ?? suite.file ?? "",
      line: spec.line ?? 0,
      tags: spec.tags ?? [],
    });
  }
  for (const child of suite.suites ?? []) {
    results.push(...collectPlaywrightSpecs(child, nextAncestors));
  }
  return results;
}

/** Every test in tests/browser/*.pw.ts must carry a @desktop or @mobile Playwright tag. */
export function checkPlaywrightProjectCoverage(repoRoot: string): string[] {
  const testDir = join(repoRoot, "tests/browser");
  if (!existsSync(testDir)) return [];

  const tempDir = mkdtempSync(join(tmpdir(), "euler-pw-check-"));
  try {
    const tempConfig = join(tempDir, "pw-all.config.mjs");
    writeFileSync(
      tempConfig,
      `export default { testDir: ${JSON.stringify(testDir)}, testMatch: "**/*.pw.ts" };\n`,
    );
    const stdout = execFileSync(
      join(repoRoot, "node_modules/.bin/playwright"),
      ["test", "--list", "--reporter=json", "--config", tempConfig],
      { cwd: repoRoot, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
    );
    const report = JSON.parse(stdout) as { suites?: PlaywrightSuite[] };
    const allSpecs = (report.suites ?? []).flatMap((suite) =>
      collectPlaywrightSpecs(suite),
    );
    const issues: string[] = [];
    for (const item of allSpecs) {
      const normalizedTags = new Set(item.tags.map((t) => t.replace(/^@/, "")));
      const hasProjectTag =
        normalizedTags.has("desktop") ||
        normalizedTags.has("mobile") ||
        /@(?:desktop|mobile)\b/.test(item.title);
      if (!hasProjectTag) {
        issues.push(
          `tests/browser/${item.file}:${item.line}: test "${item.title}" has neither @desktop nor @mobile tag and would never run.`,
        );
      }
    }
    return issues;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/** Every Connect service declared in proto/euler/v1/*.proto must be registered in src/rpc/routes.ts. */
export function checkProtoServicesRegistered(repoRoot: string): string[] {
  const protoDir = join(repoRoot, "proto/euler/v1");
  const routesPath = join(repoRoot, "src/rpc/routes.ts");
  if (!existsSync(protoDir) || !existsSync(routesPath)) return [];
  const routesContent = readFileSync(routesPath, "utf8");
  const issues: string[] = [];
  for (const entry of readdirSync(protoDir)) {
    if (!entry.endsWith(".proto")) continue;
    const content = readFileSync(join(protoDir, entry), "utf8");
    for (const match of content.matchAll(/^\s*service\s+(\w+)\s*\{/gm)) {
      const serviceName = match[1]!;
      const registration = new RegExp(
        `router\\.service\\(\\s*${serviceName}\\s*,`,
      );
      if (!registration.test(routesContent)) {
        issues.push(
          `proto/euler/v1/${entry}: service ${serviceName} is not registered in src/rpc/routes.ts.`,
        );
      }
    }
  }
  return issues;
}

/** Local markdown file links in repo docs must resolve to existing paths. */
export function checkMarkdownLinks(repoRoot: string): string[] {
  const issues: string[] = [];
  const mdFiles = walkFiles(
    repoRoot,
    (rel) => rel.endsWith(".md") && !rel.includes("LICENSE"),
    repoRoot,
  );
  const linkPattern = /(?<!!)\[[^\]]+\]\(([^)]+)\)/g;
  for (const rel of mdFiles) {
    const full = join(repoRoot, rel);
    const content = readFileSync(full, "utf8").replace(/```[\s\S]*?```/g, "");
    for (const match of content.matchAll(linkPattern)) {
      const rawTarget = (match[1] ?? "").trim().split(/\s+/)[0] ?? "";
      if (
        !rawTarget ||
        rawTarget.startsWith("#") ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawTarget)
      ) {
        continue;
      }
      const pathPart = rawTarget.split("#")[0] ?? "";
      if (!pathPart) continue;
      const target = resolve(dirname(full), pathPart);
      if (
        !existsSync(target) ||
        (!statSync(target).isFile() && !statSync(target).isDirectory())
      ) {
        issues.push(`${rel}: broken local link "${rawTarget}".`);
      }
    }
  }
  return issues;
}

const CHECK_COMMAND = "bun --no-env-file scripts/check.ts";
const REQUIRED_GATE_STEPS = [
  "proto:check",
  "arch:check",
  "lint",
  "typecheck",
  "test",
  "build",
] as const;
const MUTATING_GATE_STEPS = new Set(["format", "proto:generate"]);
const WRITE_FLAG = /(?:^|\s)--(?:write|fix)\b/;
const STEPS_OUTSIDE_CHECK = new Set([
  "perf:check",
  "test:browser",
  "test:linux",
]);

/** `bun run check` must stay read-only, isolated from .env, and cover every required portable step. */
export function checkGateConformance(repoRoot: string): string[] {
  const { scripts = {} } = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { scripts?: Record<string, string> };
  const issues: string[] = [];
  if (scripts.check !== CHECK_COMMAND) {
    issues.push(`package.json: "check" must be "${CHECK_COMMAND}".`);
  }
  for (const name of ["check", "lint"]) {
    if (WRITE_FLAG.test(scripts[name] ?? "")) {
      issues.push(
        `package.json: "${name}" must be read-only; put fixes in "format".`,
      );
    }
  }

  const gate = stripComments(
    readFileSync(join(repoRoot, "scripts/check.ts"), "utf8"),
  );
  const stepList = gate.match(/\bSTEPS\s*=\s*\[([^\]]*)\]/)?.[1] ?? "";
  const steps = [...stepList.matchAll(/["']([^"']+)["']/g)].map(
    (match) => match[1]!,
  );
  if (steps.length === 0) {
    issues.push("scripts/check.ts: no steps found in the STEPS array.");
  } else {
    const stepSet = new Set(steps);
    for (const required of REQUIRED_GATE_STEPS) {
      if (!stepSet.has(required)) {
        issues.push(
          `scripts/check.ts: missing required portable gate step "${required}".`,
        );
      }
    }
  }
  for (const step of steps) {
    const command = scripts[step]?.trim();
    if (!command) {
      issues.push(
        `scripts/check.ts: step "${step}" is not defined in package.json.`,
      );
    }
    if (
      MUTATING_GATE_STEPS.has(step) ||
      (command && WRITE_FLAG.test(command))
    ) {
      issues.push(
        `scripts/check.ts: step "${step}" must stay read-only and not mutate tracked files.`,
      );
    }
    if (STEPS_OUTSIDE_CHECK.has(step)) {
      issues.push(
        `scripts/check.ts: "${step}" must stay out of the portable gate and run as its own command.`,
      );
    }
  }
  return issues;
}

export function runConventionChecks(
  repoRoot = DEFAULT_ROOT,
  options: { includePlaywright?: boolean; includeIosIcons?: boolean } = {},
): string[] {
  const { includePlaywright = true, includeIosIcons = true } = options;
  return [
    ...checkUiRpcBoundary(repoRoot),
    ...checkSafeStorageBoundary(repoRoot),
    ...checkUiTypesReexports(repoRoot),
    ...checkGenericUiPrimitives(repoRoot),
    ...checkBrowserTestConventions(repoRoot),
    ...checkTestFilePlacement(repoRoot),
    ...checkRegressionTestComments(repoRoot),
    ...checkTestDeterminism(repoRoot),
    ...(includePlaywright ? checkPlaywrightProjectCoverage(repoRoot) : []),
    ...(includeIosIcons ? checkIosIcons(repoRoot) : []),
    ...checkProtoServicesRegistered(repoRoot),
    ...checkMarkdownLinks(repoRoot),
    ...checkGateConformance(repoRoot),
  ];
}

if (import.meta.main) {
  const issues = runConventionChecks(DEFAULT_ROOT);
  if (issues.length > 0) {
    for (const issue of issues) console.error(`[conventions] ${issue}`);
    process.exit(1);
  }
}
