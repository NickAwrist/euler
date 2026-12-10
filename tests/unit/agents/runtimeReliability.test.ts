import { expect, spyOn, test } from "bun:test";
import type { OutputAttachment } from "../../../src/attachments/types";
import { setBraveSearchApiKey } from "../../../src/db";
import { AgentStore } from "../../../src/db/agents";
import { getSessionById } from "../../../src/db/sessions";
import { eventHub } from "../../../src/events/eventHub";
import { workspaceService } from "../../../src/workspaces/WorkspaceService";
import { useProcessEnv } from "../../support/env";
import { seedSession } from "../../support/factories";
import { gate } from "../../support/gate";
import { TINY_PNG_BASE64, useScriptedModel } from "../../support/model";
import { net } from "../../support/net";
import { createRuntime } from "../../support/runtime";
import { until } from "../../support/until";
import { newUser } from "../../support/users";

for (const resume of ["deliver", "message"] as const) {
  test(`setup failure holds input without retrying until ${resume}`, async () => {
    const model = useScriptedModel();
    const { id: owner } = newUser();
    const runtime = createRuntime();
    const id = seedSession(owner, { model: model.id });
    const main = runtime.main(owner, id);
    const fault = spyOn(workspaceService, "resolveSession").mockRejectedValue(
      new Error("Workspace unavailable"),
    );
    try {
      runtime.send(main, { content: "Original", attachmentIds: [] });
      await until(
        "input held after setup failure",
        () => runtime.snapshot(owner, id).held && !runtime.busy(owner, id),
      );
      await Promise.resolve();
      await Promise.resolve();
      expect(fault).toHaveBeenCalledTimes(1);
      expect(model.requests).toHaveLength(0);
      expect(runtime.store.undelivered(main.id)).toMatchObject([
        { content: "Original", held: true },
      ]);
      expect(runtime.snapshot(owner, id).history).toHaveLength(1);

      fault.mockRestore();
      model.reply({ text: "Recovered reply" });
      if (resume === "deliver") runtime.deliver(main);
      else runtime.send(main, { content: "Try again", attachmentIds: [] });
      await until(
        "resumed reply completed",
        () => model.requests.length === 1 && !runtime.busy(owner, id),
      );
      expect(runtime.store.undelivered(main.id)).toHaveLength(0);
      expect(
        runtime
          .snapshot(owner, id)
          .history.filter((m) => m.content === "Original"),
      ).toHaveLength(1);
    } finally {
      fault.mockRestore();
      await runtime.deleteSession(owner, id);
    }
  });
}

test("a child error reports failure and leaves the child ready with its context", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const worker = {
    ...main,
    id: crypto.randomUUID(),
    parentId: main.id,
    kind: "general" as const,
    history: [],
    checkpoints: {},
  };
  runtime.store.save(worker);

  try {
    model.reply(
      { status: 429, message: "Rate limit exceeded" },
      { text: "Failure noted" },
    );
    runtime.enqueue(worker, main.id, "message", "First assignment");
    await until(
      "child failure delivered",
      () =>
        runtime.store.inbox(main.id).some((m) => m.kind === "failure") &&
        !runtime.busy(owner, id),
    );
    const errored = runtime.store.get(worker.id)!;
    expect(errored.status).toBe("idle");
    expect(errored.endedAt).toBeNull();
    expect(errored.interruption).toBe(errored.activity);

    model.reply({ text: "Recovered result" }, { text: "Result noted" });
    runtime.enqueue(worker, main.id, "message", "Try again");
    await until(
      "child result delivered",
      () =>
        runtime.store.inbox(main.id).some((m) => m.kind === "result") &&
        !runtime.busy(owner, id),
    );
    const recovered = runtime.store.get(worker.id)!;
    expect(recovered.interruption).toBeUndefined();
    expect(
      recovered.history.some((m) => m.content.includes("First assignment")),
    ).toBe(true);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("model selection and message acceptance commit together and survive reload", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const nextModel = "openrouter:test/switched";
  const fault = spyOn(runtime.store, "enqueue").mockImplementation(() => {
    throw new Error("Inbox unavailable");
  });
  try {
    expect(() =>
      runtime.send(main, {
        content: "Rejected",
        model: nextModel,
        attachmentIds: [],
      }),
    ).toThrow("Inbox unavailable");
    expect(getSessionById(owner, id)?.model).toBe(model.id);
    expect(new AgentStore().get(main.id)?.model).toBe(model.id);

    fault.mockRestore();
    model.reply({ text: "Switched reply" });
    runtime.send(main, {
      content: "Accepted",
      model: nextModel,
      attachmentIds: [],
    });
    await until(
      "accepted message completed",
      () =>
        runtime.snapshot(owner, id).history.length === 2 &&
        !runtime.busy(owner, id),
    );
    expect(getSessionById(owner, id)?.model).toBe(nextModel);
    expect(new AgentStore().get(main.id)?.model).toBe(nextModel);
  } finally {
    fault.mockRestore();
    await runtime.deleteSession(owner, id);
  }
});

test("child outputs survive waiting and result delivery without depending on reply text", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const child = {
    ...main,
    id: crypto.randomUUID(),
    parentId: main.id,
    kind: "general" as const,
  };
  runtime.store.save(child);

  setBraveSearchApiKey("brave-child-outputs-test");
  net.json(
    (url) =>
      url.href.startsWith("https://api.search.brave.com/res/v1/web/search"),
    {
      web: {
        results: [
          {
            title: "Mocked Search Result 1",
            url: "https://example.com/result1",
            description: "Lighthouse facts",
          },
        ],
      },
    },
  );
  net.json("https://openrouter.ai/api/v1/images/models", {
    data: [{ id: "test/image-model", name: "Test: Image Model" }],
  });
  net.json("https://openrouter.ai/api/v1/images", {
    data: [{ b64_json: TINY_PNG_BASE64 }],
  });

  model.respond((req) => {
    if (!req.isMain && !req.called("ask_parent")) {
      return {
        tools: [
          { name: "web_search", args: { query: "lighthouses" } },
          { name: "generate_image", args: { prompt: "A lighthouse" } },
          { name: "ask_parent", args: { question: "May I finish?" } },
          // Repeated search returns the same source to exercise deduplication.
          { name: "web_search", args: { query: "lighthouses" } },
        ],
      };
    }
    if (!req.isMain) return { text: "All done." };
    return { text: "Noted." };
  });

  try {
    runtime.enqueue(child, main.id, "task", "Generate a report");
    await until(
      "child waiting after collecting outputs",
      () => runtime.store.get(child.id)?.status === "waiting",
    );
    const outputs = runtime.store.get(child.id)!.pendingOutputs;
    expect(outputs).toEqual([
      {
        kind: "web_source",
        title: "Mocked Search Result 1",
        url: "https://example.com/result1",
      },
      expect.objectContaining({
        kind: "image",
        name: "a-lighthouse.png",
        mimeType: "image/png",
      }),
    ]);
    expect(new AgentStore().get(child.id)?.pendingOutputs).toEqual(outputs);

    runtime.enqueue(child, main.id, "message", "Finish");
    const report = () =>
      runtime.store.inbox(main.id).find((m) => m.kind === "result");
    await until(
      "child report delivered to parent",
      () => report()?.deliveredAt != null && !runtime.busy(owner, id),
    );
    expect(report()?.attachments).toEqual(outputs);
    expect(report()?.content).not.toContain("result1");
    const { history } = runtime.snapshot(owner, id);
    const replies = history.length;
    expect(history.at(-1)?.attachments).toEqual(outputs);

    runtime.send(runtime.store.get(main.id)!, {
      content: "Thanks",
      attachmentIds: [],
    });
    await until(
      "follow-up reply completed",
      () =>
        runtime.snapshot(owner, id).history.length === replies + 2 &&
        !runtime.busy(owner, id),
    );
    expect(
      runtime.snapshot(owner, id).history.at(-1)?.attachments ?? [],
    ).toEqual([]);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("restart preserves outputs already delivered to an interrupted parent exactly once", async () => {
  const { id: owner } = newUser();
  const first = createRuntime();
  const id = seedSession(owner);
  const main = first.main(owner, id);
  const outputs: OutputAttachment[] = [
    {
      kind: "web_source",
      title: "Mocked Search Result 1",
      url: "https://example.com/result1",
    },
  ];
  main.status = "running";
  main.pendingOutputs = outputs;
  first.store.save(main);
  first.store.saveReply(main, "Partial reply");

  const recovered = createRuntime();
  try {
    recovered.recover();
    recovered.recover();
    expect(recovered.snapshot(owner, id).history).toHaveLength(1);
    expect(recovered.snapshot(owner, id).history[0]?.attachments).toEqual(
      outputs,
    );
    expect(recovered.store.get(main.id)?.pendingOutputs).toEqual([]);
  } finally {
    await recovered.deleteSession(owner, id);
  }
});

test("a failure while recording an activation does not stop the runtime", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  useProcessEnv("LOG_LEVEL", "error");

  model.reply({ text: "First reply" }, { text: "Second reply" });
  const publish = eventHub.publish.bind(eventHub);
  const fault = spyOn(eventHub, "publish").mockImplementation(
    (target, event) => {
      if (event.type === "activation_ended") throw new Error("disk full");
      publish(target, event);
    },
  );
  const errors = spyOn(console, "error").mockImplementation(() => {});
  const logged = (event: string) =>
    errors.mock.calls.some(
      ([line]) =>
        typeof line === "string" &&
        (JSON.parse(line) as { event?: string }).event === event,
    );
  const settled = (length: number) =>
    runtime.snapshot(owner, id).history.length === length &&
    !runtime.busy(owner, id);
  try {
    runtime.send(main, { content: "Hello", attachmentIds: [] });
    await until(
      "unrecorded activation contained",
      () => settled(2) && logged("activation.unrecorded"),
    );
    // The end event was lost, so clients are told to reload the chat.
    expect(fault).toHaveBeenCalledWith(
      owner,
      expect.objectContaining({ type: "resync", sessionId: id }),
    );
    fault.mockRestore();
    runtime.send(runtime.store.get(main.id)!, {
      content: "Again",
      attachmentIds: [],
    });
    await until("subsequent turn completed", () => settled(4));
  } finally {
    fault.mockRestore();
    errors.mockRestore();
    await runtime.deleteSession(owner, id);
  }
});

test("a message sent mid-reply switches the main agent's model from the next call", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const hold = gate();

  model.reply({ text: ["First ", hold, "reply"] }, { text: "Second reply" });
  try {
    runtime.send(main, { content: "First", attachmentIds: [] });
    await hold.reached;

    const { queued } = runtime.send(runtime.store.get(main.id)!, {
      content: "Second",
      model: "openrouter:anthropic/claude-test",
      attachmentIds: [],
    });
    expect(queued).toBe(true);
    hold.open();

    await until(
      "both replies completed",
      () =>
        runtime.snapshot(owner, id).history.length === 4 &&
        !runtime.busy(owner, id),
    );
    expect(model.requests.map((r) => r.body.model)).toEqual([
      model.slug,
      "anthropic/claude-test",
    ]);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("a chat stays locked until the caller has deleted it", async () => {
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner);
  runtime.main(owner, id);

  const locked = await runtime.deleteSession(owner, id, async () => {
    // Stop, Deliver, and queued edits would otherwise recreate the main agent.
    expect(() => runtime.main(owner, id)).toThrow("being deleted");
    return runtime.isChanging(id);
  });
  expect(locked).toBe(true);
  expect(runtime.store.list(owner, id)).toEqual([]);
  expect(runtime.isChanging(id)).toBe(false);
});
