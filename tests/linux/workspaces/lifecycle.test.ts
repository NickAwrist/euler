import "../requireLinux";
import { expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import { agentRuntime } from "../../../src/agents/runtime/AgentRuntime";
import { getSessionById, patchSessionRow } from "../../../src/db/sessions";
import { deleteExpiredSessions } from "../../../src/sessions/lifecycle";
import { workspaceService } from "../../../src/workspaces/WorkspaceService";
import { T0, seedSession } from "../../support/factories";
import { newUser } from "../../support/users";

async function chat(owner: string, expiresAt: number | null) {
  const id = seedSession(owner, { createdAt: T0, expiresAt });
  const workspace = await workspaceService.provisionRetained(owner, id);
  await fs.writeFile(`${workspace.hostPath}/output.txt`, "output");
  return { id, hostPath: workspace.hostPath };
}

test("expiry hard-deletes idle expired chats and leaves busy, unexpired, and saved chats", async () => {
  const { id: owner } = newUser();
  const now = T0 + 10_000;
  const expired = await chat(owner, now - 1);
  const busy = await chat(owner, now - 1);
  const unexpired = await chat(owner, now + 60_000);
  const saved = await chat(owner, null);
  const trashed = await fs.readdir(workspaceService.trashRoot);
  const working = spyOn(agentRuntime, "busy").mockImplementation(
    (_owner, sessionId) => sessionId === busy.id,
  );
  try {
    await deleteExpiredSessions(now);
  } finally {
    working.mockRestore();
  }

  expect(getSessionById(owner, expired.id)).toBeNull();
  await expect(fs.access(expired.hostPath)).rejects.toThrow();
  expect(await fs.readdir(workspaceService.trashRoot)).toEqual(trashed);
  for (const kept of [busy, unexpired, saved]) {
    expect(getSessionById(owner, kept.id)).not.toBeNull();
    await fs.access(`${kept.hostPath}/output.txt`);
  }

  await deleteExpiredSessions(now);
  expect(getSessionById(owner, busy.id)).toBeNull();
});

test("expiry keeps an ephemeral chat's sandbox while a saved chat links to it", async () => {
  const { id: owner } = newUser();
  const now = T0 + 10_000;
  const expired = await chat(owner, now - 1);
  const saved = await chat(owner, null);
  patchSessionRow(owner, saved.id, { linked_workspace_id: expired.id });

  await deleteExpiredSessions(now);

  expect(getSessionById(owner, expired.id)).toBeNull();
  expect(await fs.readFile(`${expired.hostPath}/output.txt`, "utf8")).toBe(
    "output",
  );
});
