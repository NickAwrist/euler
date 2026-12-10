#!/usr/bin/env bun
/**
 * Executable architecture and repository checks run by `bun run lint`.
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
import playwrightConfig from "../playwright.config";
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

/** Browser tests must mock RPCs with typed helpers and use .pw.ts inside tests/browser/. */
export function checkBrowserTestConventions(repoRoot: string): string[] {
  const issues: string[] = [];
  const allTestFiles = walkFiles(
    join(repoRoot, "tests"),
    (rel) => /\.(ts|tsx)$/.test(rel),
    repoRoot,
  );
  const rawApiRoutePattern = /\.route\(\s*["'`][^"'`]*\/api\/[^"'`]*["'`]/;

  for (const rel of allTestFiles) {
    if (rel.startsWith("tests/browser/")) {
      if (rel.endsWith(".test.ts") || rel.endsWith(".test.tsx")) {
        issues.push(
          `${rel}: browser tests must end in .pw.ts so bun test does not run them.`,
        );
      }
      if (rel.endsWith(".pw.ts")) {
        const content = readFileSync(join(repoRoot, rel), "utf8");
        if (rawApiRoutePattern.test(content)) {
          issues.push(
            `${rel}: stubs /api/ with page.route directly; use mockApp, mockRpc, or useBackend.`,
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

type PlaywrightSuite = {
  title?: string;
  file?: string;
  specs?: Array<{ title: string; file?: string; line?: number }>;
  suites?: PlaywrightSuite[];
};

function collectPlaywrightTestTitles(
  suite: PlaywrightSuite,
  ancestors: string[] = [],
): Array<{ title: string; file: string; line: number }> {
  const nextAncestors =
    suite.title && suite.title !== suite.file
      ? [...ancestors, suite.title]
      : ancestors;
  const results: Array<{ title: string; file: string; line: number }> = [];
  for (const spec of suite.specs ?? []) {
    const fullTitle = [...nextAncestors, spec.title].join(" ").trim();
    results.push({
      title: fullTitle,
      file: spec.file ?? suite.file ?? "",
      line: spec.line ?? 0,
    });
  }
  for (const child of suite.suites ?? []) {
    results.push(...collectPlaywrightTestTitles(child, nextAncestors));
  }
  return results;
}

/** Every test in tests/browser/*.pw.ts must match at least one playwright.config.ts project grep. */
export function checkPlaywrightProjectCoverage(repoRoot: string): string[] {
  const projects = playwrightConfig.projects ?? [];
  const greps = projects
    .map((p) => p.grep)
    .filter((g): g is RegExp => g instanceof RegExp);
  if (greps.length === 0) return [];

  const tempDir = mkdtempSync(join(tmpdir(), "euler-pw-check-"));
  try {
    const tempConfig = join(tempDir, "pw-all.config.mjs");
    const testDir = join(repoRoot, "tests/browser");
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
    const allTests = (report.suites ?? []).flatMap((suite) =>
      collectPlaywrightTestTitles(suite),
    );
    const issues: string[] = [];
    for (const item of allTests) {
      if (!greps.some((regex) => regex.test(item.title))) {
        issues.push(
          `tests/browser/${item.file}:${item.line}: test "${item.title}" matches neither mobile nor desktop grep in playwright.config.ts and would never run.`,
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
    ...(includePlaywright ? checkPlaywrightProjectCoverage(repoRoot) : []),
    ...(includeIosIcons ? checkIosIcons(repoRoot) : []),
    ...checkProtoServicesRegistered(repoRoot),
    ...checkMarkdownLinks(repoRoot),
  ];
}

if (import.meta.main) {
  const issues = runConventionChecks(DEFAULT_ROOT);
  if (issues.length > 0) {
    for (const issue of issues) console.error(`[conventions] ${issue}`);
    process.exit(1);
  }
}
