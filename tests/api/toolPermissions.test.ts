import { expect, test } from "bun:test";
import {
  ApprovalDecision,
  ToolPermissionRule_Action,
} from "../../src/gen/euler/v1/permissions_pb";
import { fromProtoRule, toProtoRule } from "../../src/permissions/wire";
import { watchEvents } from "../support/events";
import { allToolsRule, bashCall } from "../support/factories";
import { useScriptedModel } from "../support/model";
import { Code, rpcCode } from "../support/rpc";
import { useFakeSandbox } from "../support/sandbox";
import { newUser } from "../support/users";

test("approval API gates execution, emits events, survives reload, and saves matching rules", async () => {
  const user = newUser();
  const other = newUser();
  const model = useScriptedModel();
  const sandbox = useFakeSandbox({ reply: () => ({ stdout: "approved\n" }) });
  await user.api.preferences.putPermissionRule({
    rule: toProtoRule(allToolsRule()),
  });

  const command = "echo approved";
  model.reply(
    { tools: [bashCall(command)] },
    { text: "Ran once." },
    { tools: [bashCall(command)] },
    { text: "Ran twice." },
  );

  const events = await watchEvents(user.api);
  const { id: sessionId } = await user.api.sessions.createSession({
    model: model.id,
  });

  await user.api.agent.sendMessage({
    sessionId,
    content: "Run it",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "approvalRequested");

  expect(sandbox.runs).toHaveLength(0);
  const [approval] = (await user.api.agent.getRuntime({ sessionId })).approvals;
  expect(approval?.arguments?.command).toBe(command);
  expect(approval?.arguments?.background === true).toBe(false);

  expect(
    await rpcCode(
      other.api.agent.respondToApproval({
        sessionId,
        approvalId: approval!.id,
        decision: ApprovalDecision.ALLOW_ONCE,
      }),
    ),
  ).toBe(Code.NotFound);
  expect(
    await rpcCode(
      user.api.agent.respondToApproval({
        sessionId,
        approvalId: approval!.id,
        decision: ApprovalDecision.UNSPECIFIED,
      }),
    ),
  ).toBe(Code.InvalidArgument);

  const answered = await user.api.agent.respondToApproval({
    sessionId,
    approvalId: approval!.id,
    decision: ApprovalDecision.ALLOW_MATCHING,
  });
  expect(answered.rule?.sessionId).toBe(sessionId);

  await events.next((event) => event.payload.case === "approvalResolved");
  await events.next((event) => event.payload.case === "activationEnded");
  expect(sandbox.runs).toHaveLength(1);

  expect(
    await rpcCode(
      user.api.agent.respondToApproval({
        sessionId,
        approvalId: approval!.id,
        decision: ApprovalDecision.ALLOW_ONCE,
      }),
    ),
  ).toBe(Code.NotFound);

  // Repeat identical call auto-approves without prompting again.
  await user.api.agent.sendMessage({
    sessionId,
    content: "Run again",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");
  expect(sandbox.runs).toHaveLength(2);
  expect(
    events.seen
      .filter((event) => event.sessionId === sessionId)
      .map((event) => event.payload.case)
      .filter(
        (kind) => kind === "approvalRequested" || kind === "approvalResolved",
      ),
  ).toEqual(["approvalRequested", "approvalResolved"]);

  await user.api.preferences.deletePermissionRule({
    ruleId: answered.rule!.id,
  });
  const prefs = (await user.api.preferences.getPreferences({})).preferences;
  expect(prefs?.toolPermissionRules.map(fromProtoRule)).toEqual([
    allToolsRule(),
  ]);
});

test("permission rule CRUD validates RE2 patterns, preserves rules, and enforces ownership", async () => {
  const { api } = newUser();
  const other = newUser().api;
  const ids = [crypto.randomUUID(), crypto.randomUUID()];

  const rule = (id: string, pattern: string) =>
    toProtoRule({
      id,
      tool: "bash",
      action: "deny",
      condition: {
        kind: "argument",
        field: "command",
        match: "regex",
        value: pattern,
      },
    });

  for (const id of ids) {
    await api.preferences.putPermissionRule({
      rule: rule(id, "^npm\\s+publish\\b"),
    });
  }
  expect(
    (await api.preferences.getPreferences({})).preferences?.toolPermissionRules,
  ).toHaveLength(2);

  for (const pattern of ["[", "(?=publish)"]) {
    expect(
      await rpcCode(
        api.preferences.putPermissionRule({ rule: rule(ids[0]!, pattern) }),
      ),
    ).toBe(Code.InvalidArgument);
  }
  for (const invalid of [
    { ...rule(ids[0]!, "a"), action: ToolPermissionRule_Action.UNSPECIFIED },
    { ...rule(ids[0]!, "a"), condition: undefined },
    { ...rule(ids[0]!, "a"), id: "not-a-uuid" },
  ]) {
    expect(
      await rpcCode(api.preferences.putPermissionRule({ rule: invalid })),
    ).toBe(Code.InvalidArgument);
  }

  await other.preferences.deletePermissionRule({ ruleId: ids[0]! });
  await api.preferences.updatePreferences({});
  const after =
    (await api.preferences.getPreferences({})).preferences
      ?.toolPermissionRules ?? [];
  expect(after).toHaveLength(2);
});

test("deleting a chat removes only its scoped permission rules", async () => {
  const { api } = newUser();
  const { id: sessionId } = await api.sessions.createSession({});
  const global = {
    id: crypto.randomUUID(),
    tool: "bash",
    action: "deny" as const,
    condition: { kind: "any" as const },
  };
  const otherChat = {
    ...global,
    id: crypto.randomUUID(),
    sessionId: "another-chat",
  };
  const scoped = {
    ...global,
    id: crypto.randomUUID(),
    sessionId,
  };

  for (const rule of [allToolsRule(), global, otherChat, scoped]) {
    await api.preferences.putPermissionRule({ rule: toProtoRule(rule) });
  }
  await api.sessions.deleteSession({ id: sessionId });

  const remaining = (
    await api.preferences.getPreferences({})
  ).preferences?.toolPermissionRules.map(fromProtoRule);
  expect(remaining).toEqual([allToolsRule(), global, otherChat]);
});
