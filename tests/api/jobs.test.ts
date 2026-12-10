import { expect, test } from "bun:test";
import { envConfig } from "../../src/env";
import { Job_Status } from "../../src/gen/euler/v1/jobs_pb";
import { watchEvents } from "../support/events";
import { bashCall } from "../support/factories";
import { useScriptedModel } from "../support/model";
import { Code, rpcCode } from "../support/rpc";
import { useFakeSandbox } from "../support/sandbox";
import { newUser } from "../support/users";

test("background bash job returns immediately, survives idle, and wakes the agent once", async () => {
  const user = newUser();
  const other = newUser();
  const model = useScriptedModel();
  const sandbox = useFakeSandbox();

  model.respond((req) => {
    const lastText = String(req.last.content ?? "");
    if (lastText.includes('kind="job"')) {
      return { text: "The background script finished automatically." };
    }
    if (req.last.role === "tool" || lastText.startsWith("<background_jobs>")) {
      return { text: "The script is running in the background." };
    }
    if (req.lastUserText === "How is it going?") {
      return { text: "Still running." };
    }
    return {
      tools: [
        bashCall("echo JOB_STARTED && echo JOB_DONE", { background: true }),
      ],
    };
  });

  const events = await watchEvents(user.api);
  const { id: sessionId } = await user.api.sessions.createSession({
    model: model.id,
  });

  await user.api.agent.sendMessage({
    sessionId,
    content: "Run the script",
    settings: { model: model.id },
  });
  const run = await sandbox.nextRun();
  run.stdout("JOB_STARTED\n");
  await events.next((event) => event.payload.case === "activationEnded");

  const { jobs } = await user.api.jobs.listJobs({ sessionId });
  expect(jobs).toHaveLength(1);
  expect(jobs[0]?.status).toBe(Job_Status.RUNNING);
  expect(await rpcCode(other.api.jobs.listJobs({ sessionId }))).toBe(
    Code.NotFound,
  );
  expect(
    await rpcCode(other.api.jobs.getJob({ sessionId, jobId: jobs[0]!.id })),
  ).toBe(Code.NotFound);

  // User can keep chatting while the job runs.
  await user.api.agent.sendMessage({
    sessionId,
    content: "How is it going?",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");

  // Completing the job wakes the agent once with the job output.
  run.stdout("JOB_DONE\n");
  run.exit(0);
  await events.next((event) => event.payload.case === "activationEnded");

  const detail = await user.api.jobs.getJob({
    sessionId,
    jobId: jobs[0]!.id,
  });
  expect(detail.job?.status).toBe(Job_Status.SUCCEEDED);
  expect(detail.job?.output?.blocks[0]?.kind).toEqual({
    case: "code",
    value: expect.objectContaining({ text: "JOB_STARTED\nJOB_DONE\n" }),
  });
  const { session } = await user.api.sessions.getSession({ id: sessionId });
  expect(session?.history.at(-1)?.content).toBe(
    "The background script finished automatically.",
  );
});

test("background jobs enforce per-session and per-owner admission limits", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const sandbox = useFakeSandbox();

  model.respond((req) => {
    const lastText = String(req.last.content ?? "");
    if (req.last.role === "tool" || lastText.startsWith("<background_jobs>")) {
      const toolMsg = req.body.messages.findLast((m) => m.role === "tool");
      return { text: String(toolMsg?.content ?? lastText) };
    }
    return {
      tools: [bashCall(`job ${req.lastUserText}`, { background: true })],
    };
  });

  const events = await watchEvents(api);
  const startJob = async (sessionId: string, label: string) => {
    await api.agent.sendMessage({
      sessionId,
      content: label,
      settings: { model: model.id },
    });
    await events.next((event) => event.payload.case === "activationEnded");
    return (
      await api.sessions.getSession({ id: sessionId })
    ).session?.history.at(-1)?.content;
  };

  const sessionLimit = envConfig.maxSessionJobs;
  const ownerLimit = envConfig.maxOwnerJobs;
  const { id: first } = await api.sessions.createSession({ model: model.id });

  for (let i = 0; i < sessionLimit; i++) {
    await startJob(first, `s1-${i}`);
  }
  const overSession = await startJob(first, "over-session");
  expect(overSession).toContain("limit");
  expect((await api.jobs.listJobs({ sessionId: first })).jobs).toHaveLength(
    sessionLimit,
  );

  // Fill remaining owner slots across additional sessions, then verify the next fails.
  let remaining = ownerLimit - sessionLimit;
  while (remaining > 0) {
    const { id } = await api.sessions.createSession({ model: model.id });
    const batch = Math.min(sessionLimit, remaining);
    for (let i = 0; i < batch; i++) {
      await startJob(id, `fill-${remaining}-${i}`);
    }
    remaining -= batch;
  }
  const { id: extra } = await api.sessions.createSession({ model: model.id });
  const overOwner = await startJob(extra, "over-owner");
  expect(overOwner).toContain("limit");
  expect(sandbox.runs).toHaveLength(ownerLimit);
});

test("failed background job records exit code and truncated output", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const sandbox = useFakeSandbox();

  model.respond((req) => {
    const lastText = String(req.last.content ?? "");
    if (lastText.includes('kind="job"')) return { text: "Job failed." };
    if (req.last.role === "tool" || lastText.startsWith("<background_jobs>"))
      return { text: "Started." };
    return { tools: [bashCall("fail-script", { background: true })] };
  });

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "Run",
    settings: { model: model.id },
  });
  const run = await sandbox.nextRun();
  await events.next((event) => event.payload.case === "activationEnded");

  run.stderr("fatal error\n");
  run.exit(7, true);
  await events.next((event) => event.payload.case === "activationEnded");

  const { jobs } = await api.jobs.listJobs({ sessionId });
  expect(jobs[0]?.status).toBe(Job_Status.FAILED);
  expect(jobs[0]?.result?.failed).toBe(true);
  expect(jobs[0]?.result?.text).toContain("status 7");
  expect(jobs[0]?.result?.text).toContain("output truncated");
});

test("stop, rewind, and delete cancel running background jobs without waking the agent", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  const sandbox = useFakeSandbox();

  model.respond((req) => {
    const lastText = String(req.last.content ?? "");
    if (req.lastUserText === "No job") return { text: "Rewound." };
    if (req.last.role === "tool" || lastText.startsWith("<background_jobs>"))
      return { text: "Started." };
    return { tools: [bashCall("long-task", { background: true })] };
  });

  const events = await watchEvents(api);

  // Stop on an ephemeral session cancels its background job without waking.
  const { id: ephemeralId } = await api.sessions.createSession({
    model: model.id,
    ephemeral: true,
  });
  await api.agent.sendMessage({
    sessionId: ephemeralId,
    content: "Run",
    settings: { model: model.id },
  });
  const stopRun = await sandbox.nextRun();
  await events.next((event) => event.payload.case === "activationEnded");

  await api.agent.stop({ sessionId: ephemeralId });
  await stopRun.cancelled;
  expect(
    (await api.jobs.listJobs({ sessionId: ephemeralId })).jobs[0]?.status,
  ).toBe(Job_Status.CANCELLED);
  expect(
    (await api.sessions.getSession({ id: ephemeralId })).session?.history,
  ).toHaveLength(2);

  // Rewind cancels jobs spawned at or after the rewind position.
  const { id: rewindId } = await api.sessions.createSession({
    model: model.id,
  });
  await api.agent.sendMessage({
    sessionId: rewindId,
    content: "Run",
    settings: { model: model.id },
  });
  const rewindRun = await sandbox.nextRun();
  await events.next((event) => event.payload.case === "activationEnded");

  await api.agent.rewind({
    sessionId: rewindId,
    position: 0,
    content: "No job",
  });
  await rewindRun.cancelled;
  await events.next((event) => event.payload.case === "activationEnded");

  // Delete cancels active jobs cleanly.
  const { id: deleteId } = await api.sessions.createSession({
    model: model.id,
  });
  await api.agent.sendMessage({
    sessionId: deleteId,
    content: "Run",
    settings: { model: model.id },
  });
  const deleteRun = await sandbox.nextRun();
  await events.next((event) => event.payload.case === "activationEnded");

  await api.sessions.deleteSession({ id: deleteId });
  await deleteRun.cancelled;
});
