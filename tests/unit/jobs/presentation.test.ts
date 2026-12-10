import { expect, test } from "bun:test";
import { RunContext } from "../../../src/RunContext";
import { BaseAgent } from "../../../src/agents/BaseAgent";
import { JobManager } from "../../../src/jobs/JobManager";
import { updateContent } from "../../../src/jobs/content";
import { permissionService } from "../../../src/permissions/PermissionService";
import { type Job, JobSchema } from "../../../src/schemas/jobs";
import { BaseTool } from "../../../src/tools/BaseTool";
import type {
  JobContext,
  RunningExecution,
} from "../../../src/tools/background";
import { JobTool } from "../../../src/tools/jobs";
import { seedSession } from "../../support/factories";
import { type Gate, gate } from "../../support/gate";
import { newUser } from "../../support/users";

class FixtureTool extends BaseTool {
  constructor(private readonly hold?: Gate) {
    super("fixture", "Test async content.");
  }
  describeInput() {
    return {
      summary: "Example",
      content: { blocks: [{ kind: "text" as const, text: "input" }] },
    };
  }
  async start(
    _args: Record<string, unknown>,
    ctx: JobContext,
  ): Promise<RunningExecution> {
    ctx.emitProgress({
      mode: "replace",
      content: { blocks: [{ kind: "text", text: "working" }] },
    });
    ctx.emitOutput({
      mode: "append",
      content: { blocks: [{ kind: "code", text: "early\n" }] },
    });
    const completion = (
      this.hold ? this.hold.wait(ctx.signal) : Promise.resolve()
    ).then(() => {
      ctx.emitOutput({
        mode: "append",
        content: { blocks: [{ kind: "code", text: "done\n" }] },
      });
      return {
        text: "early\ndone\n",
        metadata: {
          blocks: [
            {
              kind: "fields" as const,
              fields: [{ label: "Items", value: "1" }],
            },
          ],
        },
      };
    });
    return {
      completion,
      cancel: async () => {
        this.hold?.open();
        await completion.catch(() => {});
      },
    };
  }
}

function fixture() {
  const { id: owner } = newUser();
  const sessionId = seedSession(owner, { model: "test" });
  let notifications = 0;
  const completed = new Map<string, PromiseWithResolvers<Job>>();
  const waiter = (id: string) => {
    let entry = completed.get(id);
    if (!entry) {
      entry = Promise.withResolvers<Job>();
      completed.set(id, entry);
    }
    return entry;
  };
  const manager = new JobManager({
    blocked: () => false,
    changed: (job) => {
      if (job.endedAt !== null) waiter(job.id).resolve(job);
    },
    position: () => 0,
    notify: () => {
      notifications++;
    },
  });
  const ctx = new RunContext(
    new BaseAgent("test"),
    permissionService.resolve({ kind: "sandbox" }),
    undefined,
    undefined,
    undefined,
    owner,
    { kind: "sandbox", hostPath: "/tmp" },
  );
  const terminal = async (id: string) => {
    const current = manager.read(owner, sessionId, id);
    if (current.endedAt !== null) return JobSchema.parse(current);
    return JobSchema.parse(await waiter(id).promise);
  };
  return {
    owner,
    sessionId,
    manager,
    ctx,
    terminal,
    notifications: () => notifications,
  };
}

test("non-shell tools own content; live output survives completion without duplication", async () => {
  const { owner, sessionId, manager, ctx, terminal, notifications } = fixture();
  const hold = gate();
  const started = await manager
    .executor("agent", sessionId, "activation")
    .start(new FixtureTool(hold), {}, ctx);
  const { jobId } = JSON.parse(started.text);
  await hold.reached;

  const inspect = new JobTool("get_job", (id) =>
    manager.read(owner, sessionId, id),
  );
  const running = JobSchema.parse(
    JSON.parse((await inspect.execute({ jobId })).text),
  );
  expect(running.progress?.blocks).toEqual([{ kind: "text", text: "working" }]);
  expect(running.output?.blocks).toEqual([{ kind: "code", text: "early\n" }]);

  hold.open();
  const job = await terminal(jobId);
  expect(job.status).toBe("succeeded");
  expect(job.input.blocks).toEqual([{ kind: "text", text: "input" }]);
  expect(job.output?.blocks).toEqual([{ kind: "code", text: "early\ndone\n" }]);
  expect(job.metadata?.blocks).toEqual([
    { kind: "fields", fields: [{ label: "Items", value: "1" }] },
  ]);
  expect(job.result).not.toHaveProperty("metadata");
  expect(notifications()).toBe(1);
});

test("invalid content fails jobs without persisting malformed presentation", async () => {
  const { sessionId, manager, ctx, terminal } = fixture();
  for (const phase of ["output", "metadata"] as const) {
    class InvalidTool extends FixtureTool {
      override async start(
        _args: Record<string, unknown>,
        context: JobContext,
      ) {
        const content = {
          blocks: [
            { kind: "text" as const, text: "bad", label: "x".repeat(121) },
          ],
        };
        if (phase === "output") {
          context.emitOutput({ mode: "replace", content });
        }
        return {
          completion: Promise.resolve({
            text: "bad",
            ...(phase === "metadata" ? { metadata: content } : {}),
          }),
          cancel: async () => {},
        };
      }
    }
    const result = await manager
      .executor("agent", sessionId, "activation")
      .start(new InvalidTool(), {}, ctx);
    const job = await terminal(JSON.parse(result.text).jobId);
    expect(job.status).toBe("failed");
    expect(job.error?.code).toBe("JOB_OUTPUT_INVALID");
    expect(job.output).toBeNull();
    expect(job.progress).toBeNull();
    expect(job.metadata).toBeNull();
  }
});

test("stream bounds account for UTF-8 and JSON escaping", () => {
  const bounded = updateContent(null, {
    mode: "append",
    content: { blocks: [{ kind: "code", text: '😀\n"'.repeat(40000) }] },
  });
  expect(
    Buffer.byteLength(JSON.stringify(bounded.content)),
  ).toBeLessThanOrEqual(65536);
  expect(bounded.truncated).toBe(true);
});
