import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import { timestampMs } from "@bufbuild/protobuf/wkt";
import { envConfig } from "../../src/env";
import { workspaceService } from "../../src/workspaces/WorkspaceService";
import { Code, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

test("ephemeral chats carry an expiry and hard-delete their workspace", async () => {
  const { id: owner, api } = newUser();
  const ephemeral = await api.sessions.createSession({ ephemeral: true });
  const saved = await api.sessions.createSession({});

  const ttl = envConfig.ephemeralChatTtlHours * 60 * 60 * 1000;
  expect(ephemeral.expiresAt).toBeDefined();
  expect(ephemeral.createdAt).toBeDefined();
  const expiresAt = timestampMs(ephemeral.expiresAt!);
  const createdAt = timestampMs(ephemeral.createdAt!);
  expect(expiresAt - createdAt).toBe(ttl);
  expect(saved.expiresAt).toBeUndefined();

  const listed = await api.sessions.listSessions({});
  const summary = listed.sessions.find((s) => s.id === ephemeral.id);
  expect(summary?.expiresAt && timestampMs(summary.expiresAt)).toBe(expiresAt);
  const { session } = await api.sessions.getSession({ id: ephemeral.id });
  expect(session?.expiresAt && timestampMs(session.expiresAt)).toBe(expiresAt);

  const { hostPath: workspace } = await workspaceService.provisionRetained(
    owner,
    ephemeral.id,
  );
  await fs.writeFile(`${workspace}/output.txt`, "output");
  await api.sessions.deleteSession({ id: ephemeral.id });
  await expect(fs.access(workspace)).rejects.toThrow();
  expect(await fs.readdir(workspaceService.trashRoot)).toEqual([]);
  expect(await rpcCode(api.sessions.getSession({ id: ephemeral.id }))).toBe(
    Code.NotFound,
  );
});
