import { expect, test } from "bun:test";
import { getMessagesForSession } from "../../../src/db/sessions";
import { seedSession } from "../../support/factories";
import { gate } from "../../support/gate";
import { useScriptedModel } from "../../support/model";
import { createRuntime } from "../../support/runtime";
import { until } from "../../support/until";
import { newUser } from "../../support/users";

for (const edit of [false, true]) {
  test(`${edit ? "edit" : "retry"} deletes running and ended agents from discarded messages`, async () => {
    const model = useScriptedModel();
    const { id: owner } = newUser();
    const runtime = createRuntime();
    const id = seedSession(owner, { model: model.id });
    const main = runtime.main(owner, id);

    try {
      model.reply({ text: "Initial reply" });
      runtime.send(main, {
        content: "Original",
        model: model.id,
        attachmentIds: [],
      });
      await until(
        "initial reply finished",
        () =>
          runtime.snapshot(owner, id).history.length === 2 &&
          !runtime.busy(owner, id),
      );

      const ended = {
        ...runtime.store.get(main.id)!,
        id: crypto.randomUUID(),
        parentId: main.id,
        kind: "general" as const,
        spawnPosition: 1,
        status: "completed" as const,
        history: [],
      };
      runtime.store.save(ended);
      const working = {
        ...ended,
        id: crypto.randomUUID(),
        status: "idle" as const,
      };
      runtime.store.save(working);
      runtime.store.enqueue({
        agentId: main.id,
        sender: ended.id,
        kind: "result",
        content: "Discard this result",
        wakes: true,
        attachmentIds: [],
      });

      const holdChild = gate();
      model.reply(
        { text: ["Working ", holdChild, "done"] },
        { text: "Rewound reply" },
      );
      runtime.enqueue(working, main.id, "task", "Old task");
      await holdChild.reached;
      expect(runtime.store.get(working.id)?.status).toBe("running");

      await runtime.rewind(owner, id, {
        position: 0,
        ...(edit ? { content: "Edited" } : {}),
      });
      await until(
        "rewound reply finished",
        () =>
          runtime.snapshot(owner, id).history.length === 2 &&
          !runtime.busy(owner, id),
      );

      expect(runtime.store.get(ended.id)).toBeUndefined();
      expect(runtime.store.get(working.id)).toBeUndefined();
      expect(runtime.store.inbox(working.id)).toEqual([]);
      expect(
        runtime.store
          .inbox(main.id)
          .some((m) => m.sender === ended.id || m.sender === working.id),
      ).toBe(false);
      expect(runtime.snapshot(owner, id).agents).toHaveLength(1);
      expect(runtime.snapshot(owner, id).history[0]?.content).toBe(
        edit ? "Edited" : "Original",
      );
      expect(
        runtime.store
          .get(main.id)
          ?.history.some((m) => m.content.includes("Discard this result")),
      ).toBe(false);
    } finally {
      await runtime.deleteSession(owner, id);
    }
  });
}

test("rewinding keeps reports from subagents that stay in the conversation", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });

  model.respond((req) => {
    if (!req.isMain) return { text: "42" };
    if (!req.called("spawn_agent")) {
      return {
        tools: [
          {
            name: "spawn_agent",
            args: {
              kind: "general",
              title: "Research",
              prompt: "Find the answer",
              wait: false,
            },
          },
        ],
      };
    }
    if (
      req.body.messages.some((m) => String(m.content).includes('kind="result"'))
    ) {
      return { text: "The background result is 42." };
    }
    return { text: "Working in the background." };
  });

  try {
    const main = runtime.main(owner, id);
    runtime.send(main, {
      content: "Research",
      model: model.id,
      attachmentIds: [],
    });
    await until(
      "background result delivered",
      () =>
        getMessagesForSession(owner, id).some(
          (m) => m.content === "The background result is 42.",
        ) && !runtime.busy(owner, id),
    );

    runtime.send(runtime.store.get(main.id)!, {
      content: "Second",
      model: model.id,
      attachmentIds: [],
    });
    await until(
      "second turn completed",
      () =>
        getMessagesForSession(owner, id).filter((m) => m.role === "user")
          .length === 2 && !runtime.busy(owner, id),
    );

    const child = runtime.store
      .list(owner, id)
      .find((a) => a.kind === "general")!;
    const position = getMessagesForSession(owner, id).findIndex(
      (m) => m.content === "Second",
    );

    // The child reports while the rewind is in progress.
    const rewound = runtime.rewind(owner, id, { position });
    runtime.enqueue(
      runtime.store.get(main.id)!,
      child.id,
      "result",
      "Late result",
    );
    await rewound;
    await until(
      "late result delivered after rewind",
      () =>
        runtime.store
          .get(main.id)!
          .history.some((m) => String(m.content).includes("Late result")) &&
        !runtime.busy(owner, id),
    );
    expect(runtime.store.get(child.id)?.status).toBe("idle");
  } finally {
    await runtime.deleteSession(owner, id);
  }
});
