import { afterEach, describe, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Capability } from "../../src/features/Feature";
import { permissionService } from "../../src/permissions/PermissionService";
import {
  BubblewrapSandboxRunner,
  type SandboxRunOptions,
  type SandboxRunResult,
} from "../../src/sandbox/SandboxRunner";
import { discoverToolchains } from "../../src/sandbox/toolchains";
import type { Workspace } from "../../src/workspaces/WorkspaceService";
import { useProcessEnv } from "../support/env";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

type RunnerInternals = {
  probe(): Promise<Capability>;
  spawnSandbox(
    args: string[],
    options: SandboxRunOptions,
  ): Promise<SandboxRunResult>;
};

describe("BubblewrapSandboxRunner (cross-platform)", () => {
  test("fails closed when containment capability is unavailable", async () => {
    const runner = new BubblewrapSandboxRunner();
    spyOn(runner, "capability").mockResolvedValue({
      capable: false,
      reason: "Shell tools are disabled because bubblewrap is not installed",
    });

    await expect(
      runner.spawn({
        command: "pwd",
        workspace: { kind: "sandbox", hostPath: makeTempDir("euler-sandbox-") },
        permissions: permissionService.resolve({ kind: "sandbox" }),
      }),
    ).rejects.toThrow("Shell tools are disabled");
  });

  test("rechecks failed capability probes and caches a capable probe", async () => {
    if (process.platform !== "linux") return;
    const runner = new BubblewrapSandboxRunner();
    const probe = spyOn(runner as unknown as RunnerInternals, "probe")
      .mockResolvedValueOnce({
        capable: false,
        reason: "Shell tools are disabled because bubblewrap is not installed",
      })
      .mockResolvedValueOnce({ capable: true });

    expect(await runner.capability()).toEqual({
      capable: false,
      reason: "Shell tools are disabled because bubblewrap is not installed",
    });
    expect(await runner.capability()).toEqual({ capable: true });
    expect(await runner.capability()).toEqual({ capable: true });
    expect(probe).toHaveBeenCalledTimes(2);
  });

  test("builds isolated bwrap arguments according to workspace permissions and mode", async () => {
    const runner = new BubblewrapSandboxRunner();
    spyOn(runner, "capability").mockResolvedValue({ capable: true });
    const capturedArgs: string[][] = [];
    spyOn(
      runner as unknown as RunnerInternals,
      "spawnSandbox",
    ).mockImplementation(async (args) => {
      capturedArgs.push(args);
      return { stdout: "", stderr: "", exitCode: 0, truncated: false };
    });

    const hostPath = makeTempDir("euler-sandbox-args-");
    const sandboxWs: Workspace = { kind: "sandbox", hostPath };
    await runner
      .spawn({
        command: "echo hello",
        workspace: sandboxWs,
        permissions: permissionService.resolve(sandboxWs),
      })
      .then(({ completion }) => completion);

    const sandboxArgs = capturedArgs[0]!;
    expect(sandboxArgs).toContain("--unshare-all");
    expect(sandboxArgs).toContain("--clearenv");
    expect(sandboxArgs).not.toContain("--share-net");
    const bindIdx = sandboxArgs.indexOf("--bind");
    expect(sandboxArgs.slice(bindIdx, bindIdx + 3)).toEqual([
      "--bind",
      hostPath,
      "/workspace",
    ]);
    const shellCmd = sandboxArgs[sandboxArgs.indexOf("-c") + 1] ?? "";
    expect(shellCmd).toContain("ulimit -t");
    expect(sandboxArgs.at(-1)).toBe("echo hello");

    const localWs: Workspace = { kind: "local", hostPath };
    await runner
      .spawn({
        command: "sleep 1",
        workspace: localWs,
        permissions: permissionService.resolve(localWs),
        background: true,
      })
      .then(({ completion }) => completion);

    const localArgs = capturedArgs[1]!;
    expect(localArgs).toContain("--share-net");
    const bgShellCmd = localArgs[localArgs.indexOf("-c") + 1] ?? "";
    expect(bgShellCmd).not.toContain("ulimit -t");
  });

  test("discoverToolchains selects executable ELF binaries and skips shell shims", () => {
    const shimDir = makeTempDir("euler-shim-");
    const elfDir = makeTempDir("euler-elf-");

    const shimNode = join(shimDir, "node");
    writeFileSync(shimNode, '#!/bin/sh\nexec /missing/node "$@"\n');
    chmodSync(shimNode, 0o755);

    const elfNode = join(elfDir, "node");
    writeFileSync(elfNode, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01]));
    chmodSync(elfNode, 0o755);

    useProcessEnv("PATH", `${shimDir}:${elfDir}`);
    const discovered = discoverToolchains();
    expect(discovered.find((tool) => tool.name === "node")?.path).toBe(
      realpathSync(elfNode),
    );

    // Non-executable ELF files are also skipped.
    chmodSync(elfNode, 0o644);
    expect(
      discoverToolchains().find((tool) => tool.name === "node"),
    ).toBeUndefined();
  });
});
