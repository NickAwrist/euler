import { expect, spyOn, test } from "bun:test";
import type { AgentRuntime } from "../../../src/agents/runtime/AgentRuntime";
import type { AgentRecord } from "../../../src/db/agents";
import { getMessagesForSession } from "../../../src/db/sessions";
import { seedSession } from "../../support/factories";
import { gate } from "../../support/gate";
import { useScriptedModel } from "../../support/model";
import { createRuntime } from "../../support/runtime";
import { until } from "../../support/until";
import { newUser } from "../../support/users";

function child(runtime: AgentRuntime, main: AgentRecord): AgentRecord {
  const record: AgentRecord = {
    ...main,
    id: crypto.randomUUID(),
    parentId: main.id,
    kind: "general",
    history: [],
    checkpoints: {},
  };
  runtime.store.save(record);
  return record;
}

test("reports arriving during an activation exhaust the budget and can be delivered later", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const holds = Array.from({ length: 10 }, () => gate());

  model.reply(
    ...holds.map((hold, index) => ({
      text: [`Report ${index} `, hold, "done"],
    })),
    { text: "Delivered after hold" },
  );

  try {
    runtime.enqueue(main, "child", "result", "First report");
    await holds[0]!.reached;
    const activation = runtime.snapshot(owner, id).activation?.id;
    expect(activation).toBeDefined();

    for (let n = 1; n < 10; n++) {
      runtime.enqueue(main, "child", "result", `Report ${n}`);
      holds[n - 1]!.open();
      await holds[n]!.reached;
      expect(model.requests).toHaveLength(n + 1);
      expect(runtime.snapshot(owner, id).activation?.id).toBe(activation);
    }

    const pending = runtime.enqueue(
      main,
      "child",
      "result",
      "Report held for later",
    );
    holds[9]!.open();
    await until(
      "activation held at budget",
      () =>
        runtime.snapshot(owner, id).held &&
        runtime.store.get(main.id)?.status === "idle",
    );

    expect(model.requests).toHaveLength(10);
    expect(runtime.snapshot(owner, id).held).toBe(true);
    expect(runtime.store.undelivered(main.id).map((m) => m.id)).toContain(
      pending.id,
    );

    runtime.deliver(main);
    await until(
      "delivered report finished",
      () => model.requests.length === 11 && !runtime.busy(owner, id),
    );
    expect(runtime.snapshot(owner, id).held).toBe(false);
    expect(runtime.store.undelivered(main.id)).toHaveLength(0);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("the budget covers child calls and retains paused follow-ups until the user resumes", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const worker = child(runtime, main);
  main.automaticTurns = 10;
  runtime.store.save(main);

  try {
    runtime.enqueue(worker, main.id, "message", "New assignment");
    await until(
      "session held at budget",
      () => runtime.snapshot(owner, id).held,
    );
    expect(runtime.snapshot(owner, id).activation).toBeNull();
    expect(model.requests).toHaveLength(0);
    expect(runtime.store.undelivered(worker.id)).toHaveLength(1);

    model.respond(() => ({ text: "Resumed" }));
    runtime.enqueue(main, "user", "user", "Continue");
    expect(runtime.store.get(main.id)?.automaticTurns).toBe(0);
    await until(
      "child resumed and delivered result",
      () =>
        runtime.store
          .inbox(main.id)
          .some((m) => m.kind === "result" && m.deliveredAt !== null) &&
        !runtime.busy(owner, id),
    );
    expect(
      runtime.store
        .get(worker.id)
        ?.history.some((m) => m.content.includes("New assignment")),
    ).toBe(true);
    expect(runtime.store.get(main.id)?.automaticTurns).toBeGreaterThan(0);
    expect(
      runtime.store.inbox(main.id).every((m) => m.deliveredAt !== null),
    ).toBe(true);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("dismissing the last paused subagent withdraws the parent's pause notice", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const worker = child(runtime, main);
  main.automaticTurns = 10;
  runtime.store.save(main);

  try {
    runtime.enqueue(worker, main.id, "message", "New assignment");
    await until("session held", () => runtime.snapshot(owner, id).held);
    await runtime.cancel(runtime.store.get(worker.id)!);
    expect(runtime.snapshot(owner, id).held).toBe(false);
    expect(model.requests).toHaveLength(0);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("ready-agent follow-ups queue behind three admitted children", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const children = Array.from({ length: 4 }, () => child(runtime, main));
  const holds = Array.from({ length: 3 }, () => gate());
  let started = 0;

  model.respond((req) => {
    if (req.isMain) return { text: "Acknowledged" };
    const hold = holds[started++];
    return hold
      ? { text: ["Working ", hold, "done"] }
      : { text: "Fourth child done" };
  });

  try {
    for (const agent of children) {
      runtime.enqueue(agent, main.id, "message", "Follow up");
    }
    await Promise.all(holds.map((hold) => hold.reached));
    await until(
      "fourth child queued",
      () => runtime.store.get(children[3]!.id)?.status === "queued",
    );
    expect(
      runtime.store
        .view(owner, id)
        .filter((a) => a.kind === "general" && a.status === "running"),
    ).toHaveLength(3);

    for (const hold of holds) hold.open();
    await until("all children idle", () =>
      children.every((a) => runtime.store.get(a.id)?.status === "idle"),
    );
    expect(
      children.every((a) =>
        runtime.store.get(a.id)?.history.some((m) => m.role === "assistant"),
      ),
    ).toBe(true);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("waiting children reserve child slots but can receive answers without deadlocking", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  const waiting = Array.from({ length: 3 }, () => child(runtime, main));
  for (const agent of waiting) {
    agent.status = "waiting";
    runtime.store.save(agent);
  }
  const extra = child(runtime, main);

  model.respond(() => ({ text: "Completed" }));
  try {
    runtime.enqueue(extra, main.id, "message", "Wait your turn");
    await until(
      "extra child queued",
      () => runtime.store.get(extra.id)?.status === "queued",
    );
    runtime.enqueue(waiting[0]!, main.id, "message", "Here is your answer");
    await until(
      "both children delivered results",
      () =>
        runtime.store.inbox(main.id).filter((m) => m.kind === "result")
          .length === 2 && runtime.store.get(extra.id)?.status === "idle",
    );
    expect(runtime.store.get(extra.id)?.status).toBe("idle");
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("removing queued input reconciles status only when the last runnable message is gone", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime({ maxRunning: 4 });
  const mains = Array.from({ length: 5 }, () =>
    runtime.main(owner, seedSession(owner, { model: model.id })),
  );
  const holds = Array.from({ length: 4 }, () => gate());
  let started = 0;

  model.respond(() => {
    const hold = holds[started++];
    return hold ? { text: ["Working ", hold, "done"] } : { text: "Done" };
  });

  try {
    for (const main of mains) runtime.enqueue(main, "user", "user", "Run");
    const queued = mains[4]!;
    await Promise.all(holds.map((hold) => hold.reached));
    await until(
      "fifth session queued",
      () => runtime.store.get(queued.id)?.status === "queued",
    );

    const second = runtime.enqueue(queued, "user", "user", "Another message");
    const first = runtime.store.undelivered(queued.id)[0]!;
    expect(runtime.removeQueued(queued, first.id)).toBe(true);
    expect(runtime.store.get(queued.id)?.status).toBe("queued");
    expect(runtime.removeQueued(queued, second.id)).toBe(true);
    expect(runtime.busy(owner, queued.sessionId)).toBe(false);
    expect(runtime.removeQueued(queued, second.id)).toBe(false);

    for (const hold of holds) hold.open();
    await until("all sessions idle", () =>
      mains.every((a) => !runtime.busy(owner, a.sessionId)),
    );
    expect(getMessagesForSession(owner, queued.sessionId)).toHaveLength(0);
  } finally {
    for (const main of mains) {
      await runtime.deleteSession(owner, main.sessionId);
    }
  }
});

test("failed initial-prompt persistence rolls back the spawned agent", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);

  model.reply(
    {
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
    },
    { text: "Spawn failed." },
  );

  const enqueue = runtime.store.enqueue.bind(runtime.store);
  const fault = spyOn(runtime.store, "enqueue").mockImplementation(
    (message) => {
      if (message.kind === "task") throw new Error("Injected inbox failure");
      return enqueue(message);
    },
  );
  try {
    runtime.enqueue(main, "user", "user", "Create a helper");
    await until(
      "main reply completed after spawn failure",
      () =>
        getMessagesForSession(owner, id).length === 2 &&
        !runtime.busy(owner, id),
    );
    expect(runtime.store.list(owner, id)).toHaveLength(1);
    expect(
      runtime.store
        .get(main.id)
        ?.history.some(
          (m) =>
            m.role === "tool" && m.content.includes("Injected inbox failure"),
        ),
    ).toBe(true);
  } finally {
    fault.mockRestore();
    await runtime.deleteSession(owner, id);
  }
});

for (const target of ["main", "child"] as const) {
  test(`${target} tool continuations do not spend the automatic-turn budget`, async () => {
    const model = useScriptedModel();
    const { id: owner } = newUser();
    const runtime = createRuntime();
    const id = seedSession(owner, { model: model.id });
    const main = runtime.main(owner, id);
    const worker = child(runtime, main);
    const stop = gate();
    let count = 0;

    model.respond(() => {
      count += 1;
      if (count <= 12) {
        return {
          tools: [{ id: `loop-${count}`, name: "missing_tool", args: {} }],
        };
      }
      return { text: [stop, "Finished"] };
    });

    try {
      if (target === "main") {
        runtime.send(main, {
          content: "Work until finished",
          model: model.id,
          attachmentIds: [],
        });
      } else {
        runtime.enqueue(worker, main.id, "message", "Work until finished");
      }

      await stop.reached;
      expect(model.requests.length).toBeGreaterThan(11);
      // Only the child's delivery from the parent is automatic; user input is exempt.
      expect(runtime.store.get(main.id)?.automaticTurns).toBe(
        target === "main" ? 0 : 1,
      );
      expect(runtime.snapshot(owner, id).held).toBe(false);
    } finally {
      await runtime.deleteSession(owner, id);
    }
  });
}

test("a blocking spawn does not prevent answering children that occupy all child slots", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);
  for (let n = 0; n < 3; n++) {
    const agent = child(runtime, main);
    agent.status = "waiting";
    runtime.store.save(agent);
  }

  model.reply(
    {
      tools: [
        {
          name: "spawn_agent",
          args: {
            kind: "general",
            title: "Research",
            prompt: "Find the answer",
            wait: true,
          },
        },
      ],
    },
    { text: "Working in the background." },
  );

  try {
    runtime.enqueue(main, "user", "user", "Create another helper");
    await until(
      "blocking spawn returned while slots occupied",
      () =>
        getMessagesForSession(owner, id).length === 2 &&
        runtime.store.get(main.id)?.status === "idle",
    );
    expect(
      runtime.store
        .view(owner, id)
        .filter((a) => a.kind === "general" && a.status === "queued"),
    ).toHaveLength(1);
    const spawned = runtime.store
      .get(main.id)
      ?.history.find(
        (m) => m.role === "tool" && m.content.includes('"status":"queued"'),
      );
    // The child's activity is still its prompt, which is not a result.
    expect(JSON.parse(spawned!.content)).not.toHaveProperty("result");
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("the user's reason says whether a subagent was dismissed or stopped", async () => {
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner);
  const main = runtime.main(owner, id);
  const ready = child(runtime, main);
  ready.status = "idle";
  const waiting = child(runtime, main);
  waiting.status = "waiting";
  for (const agent of [ready, waiting]) runtime.store.save(agent);
  const reason = (agentId: string) =>
    runtime.store.inbox(agentId).find((m) => m.kind === "control")?.content;

  try {
    await runtime.cancel(ready);
    await runtime.cancel(waiting);
    expect(runtime.store.get(ready.id)?.status).toBe("completed");
    expect(reason(ready.id)).toBe("Dismissed by user");
    expect(runtime.store.get(waiting.id)?.status).toBe("cancelled");
    expect(reason(waiting.id)).toBe("Stopped by user");
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("stopping a waiting subagent withdraws its unanswered question", async () => {
  const { id: owner } = newUser();
  const runtime = createRuntime();
  const id = seedSession(owner);
  const main = runtime.main(owner, id);
  const waiting = child(runtime, main);
  waiting.status = "waiting";
  runtime.store.save(waiting);

  try {
    runtime.enqueue(main, waiting.id, "question", "May I proceed?");
    // Hold it before the scheduler runs, so the main agent does not answer.
    runtime.store.hold(main.id, true);
    await runtime.cancel(waiting);
    expect(runtime.store.get(waiting.id)?.status).toBe("cancelled");
    expect(
      runtime.store.undelivered(main.id).some((m) => m.kind === "question"),
    ).toBe(false);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});

test("the scheduler queues work beyond the configured limit and frees slots as work ends", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const limit = 2;
  const runtime = createRuntime({ maxRunning: limit });
  const ids = Array.from({ length: limit + 1 }, () =>
    seedSession(owner, { model: model.id }),
  );
  const holds = Array.from({ length: limit + 1 }, () => gate());
  let started = 0;

  model.respond(() => ({
    text: ["Working ", holds[started++]!, "done"],
  }));

  try {
    for (const id of ids) {
      runtime.enqueue(runtime.main(owner, id), "user", "user", "Run");
    }
    await Promise.all([holds[0]!.reached, holds[1]!.reached]);
    await until(
      "third session queued",
      () => runtime.main(owner, ids[limit]!).status === "queued",
    );
    expect(
      ids.filter((id) => runtime.snapshot(owner, id).activation),
    ).toHaveLength(limit);
    expect(holds[limit]!.isReached).toBe(false);

    holds[0]!.open();
    await holds[limit]!.reached;
    expect(
      ids.filter((id) => runtime.snapshot(owner, id).activation).length,
    ).toBeLessThanOrEqual(limit);

    holds[1]!.open();
    holds[limit]!.open();
    await until("all sessions finished", () =>
      ids.every((id) => !runtime.busy(owner, id)),
    );
    expect(
      ids.every((id) => getMessagesForSession(owner, id).length === 2),
    ).toBe(true);
  } finally {
    for (const id of ids) await runtime.deleteSession(owner, id);
  }
});
