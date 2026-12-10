import { expect, spyOn, test } from "bun:test";
import { AgentStore } from "../../../src/db/agents";
import { getDb } from "../../../src/db/connection";
import { createSchema } from "../../../src/db/schema";
import { getMessagesForSession } from "../../../src/db/sessions";
import { T0, seedSession } from "../../support/factories";
import { useScriptedModel } from "../../support/model";
import { createRuntime } from "../../support/runtime";
import { until } from "../../support/until";
import { newUser } from "../../support/users";

test("restart preserves an interrupted main reply without retrying and repairs child tool history", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const id = seedSession(owner, { model: model.id });
  const first = createRuntime();
  const main = first.main(owner, id);
  main.status = "running";
  first.store.save(main);
  first.store.saveReply(main, "Partial response");
  const step = { kind: "llm_call", status: "running", turnIndex: 0 };
  first.store.saveStep(main, "activation", 0, step);
  const child = {
    ...main,
    id: crypto.randomUUID(),
    kind: "general" as const,
    parentId: main.id,
    title: "Recovery",
    history: [
      {
        role: "assistant",
        content: "",
        tool_calls: [
          {
            id: "side-effect",
            function: { name: "bash", arguments: { command: "touch file" } },
          },
        ],
      },
    ],
  };
  first.store.save(child);
  first.store.saveHistory(child, child.history);
  createSchema(getDb());

  const recovered = createRuntime();
  try {
    recovered.recover();
    await Promise.resolve();
    await Promise.resolve();

    expect(getMessagesForSession(owner, id)[0]?.content).toContain(
      "Partial response",
    );
    expect(getMessagesForSession(owner, id)[0]?.content).toContain(
      "interrupted",
    );
    // The step a restart cut off is shown as failed, not running forever.
    expect(getMessagesForSession(owner, id)[0]?.steps).toMatchObject([
      { ...step, status: "error", error: "Interrupted by server restart" },
    ]);
    expect(recovered.store.steps(main.id)).toEqual([]);
    expect(recovered.store.get(main.id)?.status).toBe("idle");
    expect(recovered.store.get(child.id)?.status).toBe("idle");
    expect(new AgentStore().get(child.id)?.interruption).toContain(
      "server restart",
    );
    expect(model.requests).toHaveLength(0);
    expect(
      recovered.store
        .get(child.id)
        ?.history.find((m) => m.tool_call_id === "side-effect")?.content,
    ).toContain("Check the current state before retrying");
    expect(
      recovered.store.inbox(main.id).filter((m) => m.kind === "result"),
    ).toHaveLength(0);
    expect(getMessagesForSession(owner, id)).toHaveLength(1);

    model.respond(() => ({ text: "Recovered work complete" }));
    recovered.enqueue(
      recovered.store.get(child.id)!,
      main.id,
      "message",
      "Different work now",
    );
    await until("child delivers result after recovery", () =>
      recovered.store.inbox(main.id).some((m) => m.kind === "result"),
    );
    expect(
      recovered.store
        .get(child.id)
        ?.history.some((m) => m.tool_call_id === "side-effect"),
    ).toBe(true);
    expect(
      recovered.store
        .get(child.id)
        ?.history.some(
          (m) =>
            m.content === "Different work now" ||
            m.content.includes("Different work now"),
        ),
    ).toBe(true);
    expect(recovered.store.get(child.id)?.interruption).toBeUndefined();
  } finally {
    await recovered.deleteSession(owner, id);
  }
});

test("restart retains queued and waiting agents and their input without starting work", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const id = seedSession(owner, { model: model.id });
  const first = createRuntime();
  const main = first.main(owner, id);
  const children = (["queued", "waiting", "idle"] as const).map((status) => {
    const agent = {
      ...main,
      id: crypto.randomUUID(),
      parentId: main.id,
      kind: "general" as const,
      status,
    };
    first.store.save(agent);
    first.store.enqueue({
      agentId: agent.id,
      sender: main.id,
      kind: "message",
      content: `Old input for ${status}`,
      wakes: true,
      attachmentIds: [],
    });
    return agent;
  });
  const asking = {
    ...main,
    id: crypto.randomUUID(),
    parentId: main.id,
    kind: "general" as const,
    status: "waiting" as const,
  };
  first.store.save(asking);
  first.store.enqueue({
    agentId: main.id,
    sender: "user",
    kind: "user",
    content: "Queued user input",
    wakes: true,
    attachmentIds: [],
  });

  const recovered = createRuntime();
  try {
    recovered.recover();
    recovered.recover();
    await Promise.resolve();
    await Promise.resolve();

    expect(model.requests).toHaveLength(0);
    expect(recovered.snapshot(owner, id).held).toBe(true);
    for (const child of children) {
      const agent = recovered.store.get(child.id)!;
      expect(agent.status).toBe("idle");
      expect(agent.endedAt).toBeNull();
      expect(
        agent.history.filter((m) => m.content.includes("Old input")),
      ).toHaveLength(1);
      expect(
        agent.history.filter((m) =>
          m.content.includes("Ready for new instructions"),
        ),
      ).toHaveLength(1);
      expect(recovered.store.undelivered(agent.id)).toHaveLength(0);
    }
    // Waiting with nothing pending was never interrupted: it still awaits its answer.
    const stillAsking = recovered.store.get(asking.id)!;
    expect(stillAsking.status).toBe("waiting");
    expect(stillAsking.interruption).toBeUndefined();
    expect(stillAsking.history).toHaveLength(main.history.length);

    model.respond(() => ({ text: "New assignment complete" }));
    recovered.enqueue(
      recovered.store.get(children[0]!.id)!,
      main.id,
      "message",
      "A different assignment",
    );
    await until("reassigned child delivers result", () =>
      recovered.store.inbox(main.id).some((m) => m.kind === "result"),
    );
  } finally {
    await recovered.deleteSession(owner, id);
  }
});

test("recovery rolls back transcript and state together if persistence fails", async () => {
  const { id: owner } = newUser();
  const id = seedSession(owner);
  const first = createRuntime();
  const main = first.main(owner, id);
  main.status = "running";
  first.store.save(main);
  first.store.saveReply(main, "Partial reply");
  const recovered = createRuntime();
  const fault = spyOn(recovered.store, "saveHistory").mockImplementation(() => {
    throw new Error("Injected recovery failure");
  });
  try {
    expect(() => recovered.recover()).toThrow("Injected recovery failure");
    expect(getMessagesForSession(owner, id)).toHaveLength(0);
    expect(new AgentStore().get(main.id)?.status).toBe("running");
    fault.mockRestore();
    recovered.recover();
    recovered.recover();
    expect(getMessagesForSession(owner, id)).toHaveLength(1);
    expect(new AgentStore().get(main.id)?.status).toBe("idle");
  } finally {
    fault.mockRestore();
    await recovered.deleteSession(owner, id);
  }
});

test("restart loads only agents with work to recover", () => {
  const { id: owner } = newUser();
  const id = seedSession(owner);
  const store = new AgentStore();
  const runtime = createRuntime();
  const main = runtime.main(owner, id);
  const agent = (kind: "main" | "general", status: "idle" | "waiting") => {
    const record = { ...main, id: crypto.randomUUID(), kind, status };
    store.save(record);
    return record;
  };
  // A ready subagent's steps are its trace, not an open reply.
  const traced = agent("general", "idle");
  store.saveStep(traced, "activation", 0, {
    kind: "complete",
    status: "done",
    turnIndex: 0,
  });
  agent("general", "waiting");
  const pending = agent("general", "idle");
  store.enqueue({
    agentId: pending.id,
    sender: main.id,
    kind: "message",
    content: "Follow-up",
    wakes: true,
    attachmentIds: [],
  });
  const replying = agent("main", "idle");
  store.saveReply(replying, "Partial");
  const recovering = new AgentStore()
    .interrupted()
    .filter((a) => a.sessionId === id)
    .map((a) => a.id);
  expect(recovering.sort()).toEqual([pending.id, replying.id].sort());
});

test("restart records one non-waking interruption notification without restarting work", async () => {
  const model = useScriptedModel();
  const { id: owner } = newUser();
  const id = seedSession(owner, { model: model.id });
  const first = createRuntime();
  const main = first.main(owner, id);
  const job = {
    id: "job_restart",
    ownerUuid: owner,
    sessionId: id,
    agentId: main.id,
    tool: "bash",
    description: "sleep 30",
    activationId: "old",
    status: "running",
    createdAt: T0,
    endedAt: null,
    metadata: null,
    outputTruncated: false,
    input: { blocks: [] },
    progress: null,
    output: null,
    notified: false,
  };
  getDb().run("INSERT INTO jobs VALUES (?, ?, ?, ?)", [
    job.id,
    id,
    owner,
    JSON.stringify(job),
  ]);

  const recovered = createRuntime();
  try {
    recovered.recover();
    recovered.recover();
    await Promise.resolve();
    await Promise.resolve();

    expect(recovered.jobs.read(owner, id, job.id).status).toBe("interrupted");
    const notifications = recovered.store
      .inbox(main.id)
      .filter((m) => m.kind === "job");
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.wakes).toBe(false);
    expect(recovered.snapshot(owner, id).activation).toBeNull();
    expect(model.requests).toHaveLength(0);
  } finally {
    await recovered.deleteSession(owner, id);
  }
});
