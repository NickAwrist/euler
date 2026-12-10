import "../requireLinux";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { permissionService } from "../../../src/permissions/PermissionService";
import { BubblewrapSandboxRunner } from "../../../src/sandbox/SandboxRunner";
import { discoverToolchains } from "../../../src/sandbox/toolchains";
import { useProcessEnv } from "../../support/env";

const runner = new BubblewrapSandboxRunner();

test("directory policy runs development runtimes while containing files and environment", async () => {
  const tools = discoverToolchains();
  expect(tools.some((tool) => tool.name === "bun")).toBe(true);

  let root: string | undefined;
  useProcessEnv("EULER_DEVELOPMENT_TEST_SECRET", "host-only-marker");
  try {
    root = await mkdtemp(join(tmpdir(), "euler-development-"));
    const hostPath = join(root, "project");
    await mkdir(hostPath);
    await writeFile(join(hostPath, "package.json"), "{}");
    await writeFile(join(root, "secret"), "hidden");
    const workspace = {
      kind: "local" as const,
      hostPath,
    };

    const result = await runner
      .spawn({
        permissions: permissionService.resolve(workspace),
        workspace,
        command: `bun --version && bunx --version && ${tools.some((tool) => tool.name === "node") ? "node --version && " : ""}test ! -e '${root}/secret' && test -z "$EULER_DEVELOPMENT_TEST_SECRET" && touch /workspace/allowed && test ! -w /opt/euler/bin/bun && test ! -w /usr && ulimit -v && bun pm cache`,
      })
      .then(({ completion }) => completion);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("unlimited");
    expect(result.stdout.trim().split("\n").at(-1)).toStartWith("/tmp/home/");
    await expect(
      runner
        .spawn({
          permissions: permissionService.resolve(workspace),
          workspace,
          command: "touch /usr/euler-denied",
        })
        .then(({ completion }) => completion),
    ).resolves.toMatchObject({ exitCode: 1 });
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test("directory background servers are reachable from the host and another command and stop on cancellation", async () => {
  let hostPath: string | undefined;
  let execution:
    | Awaited<ReturnType<BubblewrapSandboxRunner["spawn"]>>
    | undefined;
  try {
    hostPath = await mkdtemp(join(tmpdir(), "euler-development-server-"));
    const workspace = {
      kind: "local" as const,
      hostPath,
    };
    let output = "";
    const readyPort = Promise.withResolvers<string>();
    execution = await runner.spawn({
      permissions: permissionService.resolve(workspace),
      workspace,
      background: true,
      command: `bun -e 'const server = Bun.serve({hostname:"0.0.0.0",port:0,fetch:()=>new Response("development server")}); console.log("READY",server.port);'`,
      emitOutput: (chunk) => {
        output += chunk.text;
        const match = /READY (\d+)/.exec(output);
        if (match?.[1]) readyPort.resolve(match[1]);
      },
    });

    const port = await Promise.race([
      readyPort.promise,
      execution.completion.then((result) => {
        throw new Error(
          `Server exited before READY (code ${result.exitCode}): ${output}`,
        );
      }),
    ]);

    const response = await fetch(`http://127.0.0.1:${port}`);
    expect(await response.text()).toBe("development server");
    const result = await runner
      .spawn({
        permissions: permissionService.resolve(workspace),
        workspace,
        command: `bun -e 'console.log(await (await fetch("http://127.0.0.1:${port}")).text())'`,
      })
      .then(({ completion }) => completion);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("development server");
    await execution.cancel();
    await expect(fetch(`http://127.0.0.1:${port}`)).rejects.toThrow();
  } finally {
    await execution?.cancel();
    if (hostPath) await rm(hostPath, { recursive: true, force: true });
  }
});
