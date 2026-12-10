import "../requireLinux";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { permissionService } from "../../../src/permissions/PermissionService";
import { BubblewrapSandboxRunner } from "../../../src/sandbox/SandboxRunner";
import type { Workspace } from "../../../src/workspaces/WorkspaceService";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(
    directories
      .splice(0)
      .map((directory) => fs.rm(directory, { recursive: true, force: true })),
  );
});

async function workspace(): Promise<Workspace> {
  const hostPath = await fs.mkdtemp(join(tmpdir(), "euler-runner-test-"));
  directories.push(hostPath);
  return { kind: "sandbox", hostPath };
}

describe("bubblewrap sandbox runner", () => {
  test("allows workspace writes but rejects host-system writes", async () => {
    const runner = new BubblewrapSandboxRunner();
    const activeWorkspace = await workspace();
    const escapeTarget = `/usr/euler-sandbox-escape-${crypto.randomUUID()}`;

    const result = await runner
      .spawn({
        permissions: permissionService.resolve(activeWorkspace),
        command: `touch /workspace/inside.txt; touch ${escapeTarget}`,
        workspace: activeWorkspace,
      })
      .then(({ completion }) => completion);

    expect(
      await fs.readFile(join(activeWorkspace.hostPath, "inside.txt")),
    ).toBeDefined();
    expect(result.exitCode).not.toBe(0);
    await expect(fs.access(escapeTarget)).rejects.toThrow();
  });

  test("has no network namespace access", async () => {
    const runner = new BubblewrapSandboxRunner();
    const activeWorkspace = await workspace();
    const hostNetNs = await fs.readlink("/proc/self/ns/net");

    const nsResult = await runner
      .spawn({
        permissions: permissionService.resolve(activeWorkspace),
        command: "readlink /proc/self/ns/net; wc -l < /proc/net/route",
        workspace: activeWorkspace,
      })
      .then(({ completion }) => completion);
    expect(nsResult.exitCode).toBe(0);
    const [sandboxNetNs, routeLines] = nsResult.stdout.trim().split("\n");
    expect(sandboxNetNs).toMatch(/^net:\[\d+\]$/);
    expect(sandboxNetNs).not.toBe(hostNetNs);
    expect(Number(routeLines?.trim())).toBe(1);

    const connectResult = await runner
      .spawn({
        permissions: permissionService.resolve(activeWorkspace),
        command: "bash -c 'exec 3<>/dev/tcp/1.1.1.1/53'",
        workspace: activeWorkspace,
      })
      .then(({ completion }) => completion);
    expect(connectResult.exitCode).toBe(1);
    expect(connectResult.stderr).toContain("Network is unreachable");
  });

  test("runs alternatives-backed executables inside the sandbox", async () => {
    expect(existsSync("/etc/alternatives/awk")).toBe(true);
    const result = await new BubblewrapSandboxRunner()
      .spawn({
        permissions: permissionService.resolve({ kind: "sandbox" }),
        command: "awk 'BEGIN { print 42 }'",
        workspace: await workspace(),
      })
      .then(({ completion }) => completion);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("42");
  });
});
