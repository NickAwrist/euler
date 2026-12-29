#!/usr/bin/env bun
/**
 * Portable read-only repository gate, identical locally and in CI.
 * Runs every step even after one fails so a single run reports all failures.
 */
import { spawnSync } from "node:child_process";

const STEPS = [
  "proto:check",
  "arch:check",
  "lint",
  "typecheck",
  "test",
  "build",
] as const;

const failed: string[] = [];
for (const step of STEPS) {
  const startedAt = performance.now();
  const result = spawnSync("sh", ["-c", `bun run ${step} 2>&1`], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  const seconds = ((performance.now() - startedAt) / 1000).toFixed(1);
  if (result.status === 0) {
    console.log(`ok    ${step} (${seconds}s)`);
    continue;
  }
  failed.push(step);
  console.log(`FAIL  ${step} (${seconds}s)\n${result.stdout.trimEnd()}\n`);
}

if (failed.length > 0) {
  console.log(`check failed: ${failed.join(", ")}`);
  process.exit(1);
}
console.log("check passed");
