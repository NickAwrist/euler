import { expect, test } from "bun:test";
import { Agent_Kind, Agent_Status } from "../../src/gen/euler/v1/agent_pb";
import { Message_Role } from "../../src/gen/euler/v1/sessions_pb";
import { Step_Kind } from "../../src/gen/euler/v1/steps_pb";
import { watchEvents } from "../support/events";
import { gate } from "../support/gate";
import { useScriptedModel } from "../support/model";
import { Code, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

test("queues mid-stream input at turn boundaries and enforces session ownership", async () => {
  const user = newUser();
  const other = newUser();
  const model = useScriptedModel();
  const hold = gate();
  model.reply({ text: ["First ", hold, "done"] }, { text: "Second done" });

  const events = await watchEvents(user.api);
  const { id: sessionId } = await user.api.sessions.createSession({
    model: model.id,
  });
  const send = (content: string) =>
    user.api.agent.sendMessage({
      sessionId,
      content,
      settings: { model: model.id },
    });

  expect((await send("First")).queued).toBe(false);
  await hold.reached;
  expect((await send("Second")).queued).toBe(true);
  hold.open();

  await events.next((event) => event.payload.case === "activationEnded");

  const { session } = await user.api.sessions.getSession({ id: sessionId });
  expect(session?.history.map((m) => m.role)).toEqual([
    Message_Role.USER,
    Message_Role.ASSISTANT,
    Message_Role.USER,
    Message_Role.ASSISTANT,
  ]);
  expect(await rpcCode(send("   "))).toBe(Code.InvalidArgument);
  expect(await rpcCode(other.api.agent.getRuntime({ sessionId }))).toBe(
    Code.NotFound,
  );
});

test("Stop holds queued input until Deliver resumes it and rejects invalid rewind", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const hold = gate();
  model.reply({ text: ["First ", hold, "done"] }, { text: "Second done" });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "First",
    settings: { model: model.id },
  });
  await hold.reached;
  await api.agent.sendMessage({
    sessionId,
    content: "Queued",
    settings: { model: model.id },
  });

  await api.agent.stop({ sessionId });
  await events.next((event) => event.payload.case === "activationEnded");
  const paused = await api.agent.getRuntime({ sessionId });
  expect(paused.held).toBe(true);
  expect(paused.activation).toBeUndefined();
  expect(paused.queued.map((m) => m.content)).toEqual(["Queued"]);

  expect(await rpcCode(api.agent.rewind({ sessionId, position: 99 }))).toBe(
    Code.InvalidArgument,
  );

  await api.agent.deliver({ sessionId });
  await events.next((event) => event.payload.case === "activationEnded");

  const { session } = await api.sessions.getSession({ id: sessionId });
  expect(
    session?.history
      .filter((m) => m.role === Message_Role.USER)
      .map((m) => m.content),
  ).toEqual(["First", "Queued"]);
});

test("durable child wakes the parent automatically and supports ask_parent questions", async () => {
  const { api } = newUser();
  const model = useScriptedModel();

  model.respond((req) => {
    const lastAssistant = req.body.messages.findLastIndex(
      (m) => m.role === "assistant",
    );
    const recent = req.body.messages
      .slice(lastAssistant + 1)
      .map((m) => String(m.content ?? ""))
      .join("\n");
    if (!req.isMain) {
      if (recent.includes("Use base 10")) return { text: "42" };
      return {
        tools: [
          {
            id: "ask_1",
            name: "ask_parent",
            args: { question: "Which base?" },
          },
        ],
      };
    }
    if (recent.includes('kind="question"')) {
      const childId = recent.match(/from="([^"]+)"/)?.[1] ?? "";
      return {
        tools: [
          {
            id: "ans_1",
            name: "send_message",
            args: { to: childId, content: "Use base 10" },
          },
        ],
      };
    }
    if (recent.includes('kind="result"')) {
      return { text: "The background result is 42." };
    }
    if (
      req.last.role === "tool" ||
      String(req.last.content ?? "").startsWith("<background_agents>")
    ) {
      return { text: "Working on it." };
    }
    return {
      tools: [
        {
          id: "spawn_1",
          name: "spawn_agent",
          args: {
            kind: "general",
            title: "Researcher",
            prompt: "Find the answer",
          },
        },
      ],
    };
  });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "Research this",
    settings: { model: model.id },
  });

  // Wait until the parent finishes reporting the background result.
  while (true) {
    await events.next((event) => event.payload.case === "activationEnded");
    const { session } = await api.sessions.getSession({ id: sessionId });
    if (
      session?.history.some((m) => m.content === "The background result is 42.")
    ) {
      break;
    }
  }

  const runtime = await api.agent.getRuntime({ sessionId });
  const child = runtime.agents.find((a) => a.kind === Agent_Kind.GENERAL);
  expect(child?.status).toBe(Agent_Status.IDLE);

  const detail = await api.agent.getAgent({
    sessionId,
    agentId: child!.id,
  });
  expect(
    detail.steps.filter((s) => s.kind === Step_Kind.LLM_CALL).length,
  ).toBeGreaterThanOrEqual(2);

  const main = runtime.agents.find((a) => a.kind === Agent_Kind.MAIN);
  expect(
    await rpcCode(api.agent.cancelAgent({ sessionId, agentId: main!.id })),
  ).toBe(Code.NotFound);

  await api.agent.cancelAgent({ sessionId, agentId: child!.id });
  const afterDismiss = await api.agent.getRuntime({ sessionId });
  expect(afterDismiss.agents.find((a) => a.id === child!.id)?.status).toBe(
    Agent_Status.COMPLETED,
  );
});

test("Stop spares a running child and lets its result wake the parent", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const childHold = gate();

  model.respond((req) => {
    const lastAssistant = req.body.messages.findLastIndex(
      (m) => m.role === "assistant",
    );
    const recent = req.body.messages
      .slice(lastAssistant + 1)
      .map((m) => String(m.content ?? ""))
      .join("\n");
    if (!req.isMain) return { text: ["4", childHold, "2"] };
    if (recent.includes('kind="result"')) return { text: "Result: 42" };
    if (
      req.last.role === "tool" ||
      String(req.last.content ?? "").startsWith("<background_agents>")
    )
      return { text: "Spawned child." };
    return {
      tools: [
        {
          id: "spawn_1",
          name: "spawn_agent",
          args: { kind: "general", title: "Worker", prompt: "Compute" },
        },
      ],
    };
  });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "Start",
    settings: { model: model.id },
  });
  await childHold.reached;
  // Wait for main's initial reply to finish while child stays paused.
  while ((await api.agent.getRuntime({ sessionId })).activation) {
    await events.next((event) => event.payload.case === "activationEnded");
  }

  await api.agent.stop({ sessionId });
  expect((await api.agent.getRuntime({ sessionId })).held).toBe(false);

  childHold.open();
  while (true) {
    await events.next((event) => event.payload.case === "activationEnded");
    const { session } = await api.sessions.getSession({ id: sessionId });
    if (session?.history.some((m) => m.content === "Result: 42")) break;
  }

  const { session } = await api.sessions.getSession({ id: sessionId });
  expect(session?.history.at(-1)?.content).toBe("Result: 42");
});

test("cancelAgent stops a running child without waking the parent", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const childHold = gate();

  model.respond((req) => {
    const lastText = String(req.last.content ?? "");
    if (!req.isMain) return { text: ["working ", childHold, "done"] };
    if (req.last.role === "tool" || lastText.startsWith("<background_agents>"))
      return { text: "Spawned child." };
    return {
      tools: [
        {
          id: "spawn_1",
          name: "spawn_agent",
          args: { kind: "general", title: "Worker", prompt: "Compute" },
        },
      ],
    };
  });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "Start",
    settings: { model: model.id },
  });
  await childHold.reached;
  while ((await api.agent.getRuntime({ sessionId })).activation) {
    await events.next((event) => event.payload.case === "activationEnded");
  }

  const child = (await api.agent.getRuntime({ sessionId })).agents.find(
    (a) => a.kind === Agent_Kind.GENERAL,
  );
  await api.agent.cancelAgent({ sessionId, agentId: child!.id });

  const runtime = await api.agent.getRuntime({ sessionId });
  expect(runtime.agents.find((a) => a.id === child!.id)?.status).toBe(
    Agent_Status.CANCELLED,
  );
  expect(
    (await api.sessions.getSession({ id: sessionId })).session?.history,
  ).toHaveLength(2);
});

test("blocking spawn returns the child result inline in the same reply", async () => {
  const { api } = newUser();
  const model = useScriptedModel();

  model.respond((req) => {
    const lastText = String(req.last.content ?? "");
    if (!req.isMain) return { text: "42" };
    if (
      req.last.role === "tool" ||
      lastText.startsWith("<background_agents>")
    ) {
      const toolMsg = req.body.messages.findLast((m) => m.role === "tool");
      expect(JSON.parse(String(toolMsg?.content ?? "{}"))).toMatchObject({
        status: "idle",
        result: "42",
      });
      return { text: "Inline result: 42." };
    }
    return {
      tools: [
        {
          id: "spawn_1",
          name: "spawn_agent",
          args: {
            kind: "general",
            title: "Worker",
            prompt: "Compute",
            wait: true,
          },
        },
      ],
    };
  });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "Compute now",
    settings: { model: model.id },
  });
  while (true) {
    await events.next((event) => event.payload.case === "activationEnded");
    const { session } = await api.sessions.getSession({ id: sessionId });
    if (session?.history.some((m) => m.content === "Inline result: 42.")) break;
  }

  const { session } = await api.sessions.getSession({ id: sessionId });
  expect(session?.history).toHaveLength(2);
  expect(session?.history[1]?.content).toBe("Inline result: 42.");
});

test("deleting a chat settles running main and child activations cleanly", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const childHold = gate();

  model.respond((req) => {
    const lastText = String(req.last.content ?? "");
    if (!req.isMain) return { text: ["working ", childHold, "done"] };
    if (req.last.role === "tool" || lastText.startsWith("<background_agents>"))
      return { text: "Spawned." };
    return {
      tools: [
        {
          id: "spawn_1",
          name: "spawn_agent",
          args: { kind: "general", title: "Worker", prompt: "Long work" },
        },
      ],
    };
  });

  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });
  await api.agent.sendMessage({
    sessionId,
    content: "Start",
    settings: { model: model.id },
  });
  await childHold.reached;

  await api.sessions.deleteSession({ id: sessionId });
  expect(await rpcCode(api.agent.getRuntime({ sessionId }))).toBe(
    Code.NotFound,
  );
});

test("regenerating a reply preserves replaced versions and uses requested settings", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  model.reply(
    { text: "First reply." },
    { text: "Regenerated reply." },
    { text: "Follow-up reply." },
  );

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "Hello",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");
  const first = (await api.sessions.getSession({ id: sessionId })).session
    ?.history[1];
  expect(first?.versions).toEqual([]);

  await api.agent.rewind({
    sessionId,
    position: 0,
    content: "Hello",
    versions: [{ content: first!.content, steps: first!.steps }],
    settings: {
      model: "openrouter:anthropic/claude-sonnet-5",
      reasoningEffort: "high",
    },
  });
  await events.next((event) => event.payload.case === "activationEnded");

  expect(model.requests.at(-1)?.body).toMatchObject({
    model: "anthropic/claude-sonnet-5",
    reasoning: { effort: "high" },
  });
  const afterRegen = (await api.sessions.getSession({ id: sessionId })).session;
  expect(afterRegen?.model).toBe("openrouter:anthropic/claude-sonnet-5");
  expect(afterRegen?.history).toHaveLength(2);
  expect(afterRegen?.history[1]?.versions).toMatchObject([
    { content: first!.content, steps: first!.steps },
  ]);

  await api.agent.sendMessage({
    sessionId,
    content: "Thanks",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");
  const afterFollowUp = (await api.sessions.getSession({ id: sessionId }))
    .session?.history;
  expect(afterFollowUp).toHaveLength(4);
  expect(afterFollowUp?.[1]?.versions).toHaveLength(1);
  expect(afterFollowUp?.[3]?.versions).toEqual([]);
});
