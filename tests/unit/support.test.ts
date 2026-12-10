import { describe, expect, test } from "bun:test";
import { streamOpenRouterChat } from "../../src/llm/openRouterProvider";
import { permissionService } from "../../src/permissions/PermissionService";
import { sandboxRunner } from "../../src/sandbox/SandboxRunner";
import { gate } from "../support/gate";
import { useScriptedModel } from "../support/model";
import { net, UnroutedRequestError } from "../support/net";
import { useFakeSandbox } from "../support/sandbox";

describe("test support infrastructure", () => {
  test("net rejects unrouted external requests and routes registered handlers", async () => {
    await expect(fetch("https://unrouted.example.test/data")).rejects.toThrow(
      UnroutedRequestError,
    );
    net.json("https://routed.example.test/data", { ok: true });
    const res = await fetch("https://routed.example.test/data");
    expect(await res.json()).toEqual({ ok: true });
  });

  test("ScriptedModel pauses at a gate and aborts cleanly on AbortSignal", async () => {
    const model = useScriptedModel();
    const hold = gate();
    model.reply({ text: ["hello ", hold, "world"] });

    const stream = await streamOpenRouterChat({
      model: model.slug,
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    });

    const received: string[] = [];
    const reading = (async () => {
      for await (const part of stream) {
        if (part.contentDelta) received.push(part.contentDelta);
      }
    })();

    await hold.reached;
    stream.abort();
    await expect(reading).rejects.toThrow();
    expect(received).toEqual(["hello "]);
  });

  test("ScriptedModel throws when a request has no scripted turn", async () => {
    const model = useScriptedModel();
    await expect(
      streamOpenRouterChat({
        model: model.slug,
        messages: [{ role: "user", content: "unexpected" }],
        tools: [],
      }),
    ).rejects.toThrow("unexpected request #1");
  });

  test("FakeSandbox streams output, resolves on exit, and cancels on AbortSignal", async () => {
    const sandbox = useFakeSandbox();
    expect(await sandboxRunner.capability()).toEqual({ capable: true });

    const chunks: string[] = [];
    const execution = await sandboxRunner.spawn({
      command: "echo hi",
      workspace: { kind: "sandbox", hostPath: "/tmp/fake" },
      permissions: permissionService.resolve({ kind: "sandbox" }),
      emitOutput: (chunk) => chunks.push(chunk.text),
    });

    const run = await sandbox.nextRun();
    expect(run.command).toBe("echo hi");
    run.stdout("hi\n");
    run.exit(0);

    expect(await execution.completion).toEqual({
      stdout: "hi\n",
      stderr: "",
      exitCode: 0,
      truncated: false,
    });
    expect(chunks).toEqual(["hi\n"]);
  });
});
