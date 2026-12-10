import { expect, test } from "bun:test";
import {
  effectiveUserPreferences,
  updateUserPreferences,
} from "../../../src/db/userPreferences";
import {
  allToolsRule,
  bashCall,
  permissionRule,
  seedSession,
} from "../../support/factories";
import { useScriptedModel } from "../../support/model";
import { createRuntime } from "../../support/runtime";
import { useFakeSandbox } from "../../support/sandbox";
import { until } from "../../support/until";
import { newUser } from "../../support/users";

for (const action of ["stop", "rewind", "delete"] as const) {
  test(`${action} cancels a pending approval without executing the tool or saving a rule`, async () => {
    const sandbox = useFakeSandbox({
      reply: () => ({ stdout: "executed\n", exitCode: 0 }),
    });
    const model = useScriptedModel();
    const { id: owner } = newUser();
    updateUserPreferences(owner, {
      toolPermissions: { rules: [allToolsRule()] },
    });
    const runtime = createRuntime();
    const id = seedSession(owner, { model: model.id });
    const main = runtime.main(owner, id);

    try {
      model.reply(
        { tools: [bashCall("touch forbidden.txt")] },
        { text: "Rewound without calling tools" },
      );
      runtime.send(main, { content: "Run command", attachmentIds: [] });
      await until(
        "approval requested",
        () => runtime.approvals.list(owner, id).length === 1,
      );
      const approval = runtime.approvals.list(owner, id)[0]!;

      if (action === "stop") await runtime.cancel(main);
      else if (action === "rewind") {
        await runtime.rewind(owner, id, { position: 0 });
        await until("rewound turn idle", () => !runtime.busy(owner, id));
      } else await runtime.deleteSession(owner, id);

      expect(runtime.approvals.list(owner, id)).toEqual([]);
      expect(sandbox.runs).toHaveLength(0);
      await expect(
        runtime.approvals.respond(owner, id, approval.id, {
          decision: "allow_matching",
        }),
      ).rejects.toThrow();
      expect(effectiveUserPreferences(owner).toolPermissions.rules).toEqual([
        allToolsRule(),
      ]);
    } finally {
      await runtime.deleteSession(owner, id);
    }
  });
}

test("waiting for approval releases scheduler slots and background jobs are admitted only after approval", async () => {
  const sandbox = useFakeSandbox({
    reply: () => ({ stdout: "allowed\n", exitCode: 0 }),
  });
  const model = useScriptedModel();
  const { id: owner } = newUser();
  updateUserPreferences(owner, {
    toolPermissions: { rules: [allToolsRule()] },
  });
  const runtime = createRuntime({ maxRunning: 1 });
  const ids = [
    seedSession(owner, { model: model.id }),
    seedSession(owner, { model: model.id }),
  ];

  model.respond((req) =>
    req.called("bash")
      ? { text: "Done" }
      : { tools: [bashCall("echo allowed", { background: true })] },
  );

  try {
    for (const id of ids) {
      runtime.send(runtime.main(owner, id), {
        content: "Run in background",
        attachmentIds: [],
      });
    }
    await until("both sessions awaiting approval", () =>
      ids.every((id) => runtime.approvals.list(owner, id).length === 1),
    );
    for (const id of ids) expect(runtime.jobs.list(owner, id)).toEqual([]);
    expect(sandbox.runs).toHaveLength(0);

    await Promise.all(
      ids.map((id) =>
        runtime.approvals.respond(
          owner,
          id,
          runtime.approvals.list(owner, id)[0]!.id,
          { decision: "allow_once" },
        ),
      ),
    );
    await until("both sessions settled", () =>
      ids.every((id) => !runtime.busy(owner, id)),
    );
    for (const id of ids) {
      expect(runtime.jobs.list(owner, id)[0]?.status).toBe("succeeded");
    }
    expect(sandbox.runs).toHaveLength(2);
  } finally {
    for (const id of ids) await runtime.deleteSession(owner, id);
  }
});

test("a deny added while an approved call waits for a scheduler slot still prevents execution", async () => {
  const sandbox = useFakeSandbox();
  const model = useScriptedModel();
  const { id: owner } = newUser();
  updateUserPreferences(owner, {
    toolPermissions: { rules: [allToolsRule()] },
  });
  const runtime = createRuntime({ maxRunning: 1 });
  const firstId = seedSession(owner, { model: model.id });
  const secondId = seedSession(owner, { model: model.id });

  model.respond((req) =>
    req.called("bash")
      ? { text: "Done" }
      : { tools: [bashCall(req.lastUserText!)] },
  );

  try {
    runtime.send(runtime.main(owner, firstId), {
      content: "echo first",
      attachmentIds: [],
    });
    runtime.send(runtime.main(owner, secondId), {
      content: "touch blocked.txt",
      attachmentIds: [],
    });

    await until("both sessions awaiting approval", () =>
      [firstId, secondId].every(
        (id) => runtime.approvals.list(owner, id).length === 1,
      ),
    );

    await runtime.approvals.respond(
      owner,
      firstId,
      runtime.approvals.list(owner, firstId)[0]!.id,
      { decision: "allow_once" },
    );
    const firstRun = await sandbox.nextRun();
    expect(firstRun.command).toBe("echo first");

    await runtime.approvals.respond(
      owner,
      secondId,
      runtime.approvals.list(owner, secondId)[0]!.id,
      { decision: "allow_once" },
    );
    updateUserPreferences(owner, {
      toolPermissions: {
        rules: [
          permissionRule({
            tool: "bash",
            action: "deny",
            condition: {
              kind: "argument",
              field: "command",
              match: "exact",
              value: "touch blocked.txt",
            },
          }),
        ],
      },
    });

    firstRun.stdout("first\n");
    firstRun.exit(0);

    await until(
      "both sessions settled",
      () => !runtime.busy(owner, firstId) && !runtime.busy(owner, secondId),
    );
    expect(sandbox.runs.map((run) => run.command)).toEqual(["echo first"]);
    expect(
      runtime.store
        .get(runtime.main(owner, secondId).id)
        ?.history.some((message) =>
          message.content.includes("permission rule blocks"),
        ),
    ).toBe(true);
  } finally {
    await runtime.deleteSession(owner, firstId);
    await runtime.deleteSession(owner, secondId);
  }
});

test("a blocking parent keeps waiting while its child needs user approval", async () => {
  const sandbox = useFakeSandbox({
    reply: () => ({ stdout: "child approved\n", exitCode: 0 }),
  });
  const model = useScriptedModel();
  const { id: owner } = newUser();
  updateUserPreferences(owner, {
    toolPermissions: {
      rules: [
        allToolsRule(),
        permissionRule({
          tool: "spawn_agent",
          action: "allow",
          condition: { kind: "any" },
        }),
      ],
    },
  });
  const runtime = createRuntime({ maxRunning: 1 });
  const id = seedSession(owner, { model: model.id });
  const main = runtime.main(owner, id);

  model.respond((req) => {
    if (req.isMain) {
      if (!req.called("spawn_agent")) {
        return {
          tools: [
            {
              name: "spawn_agent",
              args: {
                kind: "general",
                title: "Worker",
                prompt: "Do the work",
                wait: true,
              },
            },
          ],
        };
      }
      return { text: "Parent finished." };
    }
    if (!req.called("bash")) {
      return { tools: [bashCall("echo child approved")] };
    }
    return { text: "42" };
  });

  try {
    runtime.send(main, {
      content: "Have a child do the work and wait for it",
      attachmentIds: [],
    });
    await until(
      "child awaiting approval",
      () => runtime.approvals.list(owner, id).length === 1,
    );
    const approval = runtime.approvals.list(owner, id)[0]!;
    expect(approval.agentId).not.toBe(main.id);
    expect(runtime.store.get(approval.agentId)?.status).toBe("running");
    expect(runtime.store.get(approval.agentId)?.activity).toContain(
      "Waiting for approval",
    );

    await Promise.resolve();
    await Promise.resolve();
    expect(
      runtime.store
        .get(main.id)
        ?.history.some((message) => message.role === "tool"),
    ).toBe(false);
    expect(runtime.snapshot(owner, id).activation).not.toBeNull();

    await runtime.approvals.respond(owner, id, approval.id, {
      decision: "allow_once",
    });
    await until("session settled", () => !runtime.busy(owner, id));
    expect(
      runtime.store
        .get(main.id)
        ?.history.find((message) => message.role === "tool")?.content,
    ).toContain('"result":"42"');
    expect(sandbox.runs.map((run) => run.command)).toEqual([
      "echo child approved",
    ]);
  } finally {
    await runtime.deleteSession(owner, id);
  }
});
