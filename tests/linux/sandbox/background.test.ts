import "../requireLinux";
import { expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { permissionService } from "../../../src/permissions/PermissionService";
import { BubblewrapSandboxRunner } from "../../../src/sandbox/SandboxRunner";

test("background cancellation tears down descendants and output overflow does not terminate work", async () => {
  const root = await mkdtemp(join(tmpdir(), "euler-background-"));
  const runner = new BubblewrapSandboxRunner();
  const workspace = {
    kind: "sandbox" as const,
    hostPath: root,
  };
  let command:
    | Awaited<ReturnType<BubblewrapSandboxRunner["spawn"]>>
    | undefined;
  try {
    let output = "";
    const ready = Promise.withResolvers<void>();
    command = await runner.spawn({
      permissions: permissionService.resolve(workspace),
      workspace,
      command:
        "(printf ok > /workspace/ready; echo READY; sleep 0.2; echo leaked > /workspace/leaked.txt) & wait",
      background: true,
      emitOutput: (chunk) => {
        output += chunk.text;
        if (output.includes("READY")) ready.resolve();
      },
    });

    await Promise.race([
      ready.promise,
      command.completion.then((result) => {
        throw new Error(
          `Background process exited before READY (code ${result.exitCode}): ${output}`,
        );
      }),
    ]);

    expect(await readFile(join(root, "ready"), "utf8")).toBe("ok");
    await command.cancel();
    await command.cancel();
    await Bun.sleep(300);
    expect(
      await readFile(join(root, "leaked.txt"), "utf8").catch(() => null),
    ).toBeNull();

    const overflow = await runner
      .spawn({
        permissions: permissionService.resolve(workspace),
        workspace,
        background: true,
        command: "yes X | head -c 3000000; echo DONE",
        maxOutputBytes: 100,
      })
      .then(({ completion }) => completion);
    expect(overflow.exitCode).toBe(0);
    expect(overflow.stdout.endsWith("DONE\n")).toBe(true);
    expect(Buffer.byteLength(overflow.stdout)).toBeLessThanOrEqual(65536);
  } finally {
    await command?.cancel();
    await rm(root, { recursive: true, force: true });
  }
});
