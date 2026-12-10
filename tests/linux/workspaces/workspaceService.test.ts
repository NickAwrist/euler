import "../requireLinux";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import { agentRuntime } from "../../../src/agents/runtime/AgentRuntime";
import { getSessionById, patchSessionRow } from "../../../src/db";
import type { SessionRow } from "../../../src/db/types";
import { Message_Role } from "../../../src/gen/euler/v1/sessions_pb";
import { WorkspaceService as WorkspaceRpcService } from "../../../src/gen/euler/v1/workspace_pb";
import { isLoopbackRequest } from "../../../src/http/isLoopbackRequest";
import { USER_ID_HEADER } from "../../../src/userIdentity";
import {
  WorkspaceError,
  WorkspaceService,
  workspaceService,
} from "../../../src/workspaces/WorkspaceService";
import { T0 } from "../../support/factories";
import { startTestServer } from "../../support/http";
import { type Api, Code, rpcCode } from "../../support/rpc";
import { newUser } from "../../support/users";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function isolatedService(): Promise<WorkspaceService> {
  const root = await fs.mkdtemp(join(tmpdir(), "euler-workspace-test-"));
  roots.push(root);
  return new WorkspaceService(root);
}

function sessionRow(directory: string | null): SessionRow {
  return {
    id: "chat-a",
    owner_uuid: "owner-a",
    created_at: 0,
    updated_at: 0,
    title: null,
    model: null,
    session_directory: directory,
    workspace_kind: directory ? "local" : "sandbox",
    expires_at: T0,
    linked_workspace_id: null,
  };
}

async function download(api: Api, sessionId: string, path: string) {
  const chunks: Uint8Array[] = [];
  for await (const { part } of api.workspace.downloadFile({ sessionId, path }))
    if (part.case === "chunk") chunks.push(part.value);
  return Buffer.concat(chunks).toString();
}

describe("workspace service", () => {
  test("gives each owner and chat a different retained path", async () => {
    const workspaces = await isolatedService();
    const first = await workspaces.provisionRetained("owner-a", "chat-a");
    const second = await workspaces.provisionRetained("owner-a", "chat-b");
    const third = await workspaces.provisionRetained("owner-b", "chat-a");

    expect(
      new Set([first.hostPath, second.hostPath, third.hostPath]).size,
    ).toBe(3);
  });

  test("rejects traversal and symlinks that leave the workspace", async () => {
    const workspaces = await isolatedService();
    const workspace = await workspaces.provisionRetained("owner-a", "chat-a");
    const outside = await fs.mkdtemp(join(tmpdir(), "euler-outside-test-"));
    roots.push(outside);
    await fs.writeFile(join(outside, "secret.txt"), "secret");
    await fs.symlink(outside, join(workspace.hostPath, "escape"));

    await expect(
      workspaces.resolveExistingPath(workspace, "../secret.txt"),
    ).rejects.toBeInstanceOf(WorkspaceError);
    await expect(
      workspaces.resolveExistingPath(workspace, "escape/secret.txt"),
    ).rejects.toBeInstanceOf(WorkspaceError);
    await expect(
      workspaces.writeFile(workspace, "escape/new.txt", "bad"),
    ).rejects.toThrow();
  });

  test("maps shell paths for both local and sandbox workspaces", async () => {
    const workspaces = await isolatedService();
    const local = await fs.mkdtemp(join(tmpdir(), "euler-path-test-"));
    roots.push(local);
    for (const directory of [null, local]) {
      const workspace = await workspaces.resolveSession(sessionRow(directory));
      const target = join(workspace.hostPath, "output.txt");
      await workspaces.writeFile(workspace, "/workspace/output.txt", "output");
      expect(
        await workspaces.resolveExistingPath(workspace, "output.txt"),
      ).toBe(target);
      expect(
        await workspaces.resolveExistingPath(
          workspace,
          "/workspace/output.txt",
        ),
      ).toBe(target);
      await expect(
        workspaces.resolveExistingPath(workspace, "/workspace/../outside"),
      ).rejects.toThrow();
    }
  });

  test("scans outputs beyond 1,000 dependency files before sorting", async () => {
    const workspaces = await isolatedService();
    const workspace = await workspaces.provisionRetained("owner-a", "chat-a");
    const dependencies = join(workspace.hostPath, "dependencies");
    await fs.mkdir(dependencies);
    for (let start = 0; start < 1000; start += 50) {
      await Promise.all(
        Array.from({ length: 50 }, async (_, offset) => {
          const path = join(dependencies, `${start + offset}.txt`);
          await fs.writeFile(path, "dependency");
          await fs.utimes(path, 1, 1);
        }),
      );
    }
    await fs.writeFile(join(workspace.hostPath, "output.txt"), "output");
    const files = await workspaces.listFiles(workspace);
    expect(files).toHaveLength(1001);
    expect(files.slice(0, 200)[0]?.path).toBe("output.txt");
  });

  test("deleting a chat's sandbox never deletes its selected local directory", async () => {
    const workspaces = await isolatedService();
    const localDirectory = await fs.mkdtemp(
      join(tmpdir(), "euler-local-workspace-test-"),
    );
    roots.push(localDirectory);
    const localFile = join(localDirectory, "keep.txt");
    await fs.writeFile(localFile, "keep");
    const sandbox = await workspaces.provisionRetained("owner-a", "chat-a");
    const row = sessionRow(localDirectory);

    expect((await workspaces.resolveSession(row)).kind).toBe("local");
    await workspaces.deleteRetained(row.owner_uuid, row.id);
    await expect(fs.access(sandbox.hostPath)).rejects.toThrow();
    expect(await fs.readFile(localFile, "utf8")).toBe("keep");
  });
});

describe("workspace API", () => {
  test("file search includes matches beyond the default result cap", async () => {
    const owner = newUser();
    const other = newUser();
    const directory = await fs.mkdtemp(join(tmpdir(), "euler-file-search-"));
    roots.push(directory);
    const { id } = await owner.api.sessions.createSession({});
    patchSessionRow(owner.id, id, {
      workspace_kind: "local",
      session_directory: directory,
    });
    await fs.writeFile(join(directory, "OldTarget.ts"), "target");
    await fs.utimes(join(directory, "OldTarget.ts"), 1, 1);
    for (let start = 0; start < 201; start += 50) {
      const count = Math.min(50, 201 - start);
      await Promise.all(
        Array.from({ length: count }, (_, offset) =>
          fs.writeFile(join(directory, `${start + offset}.txt`), "newer"),
        ),
      );
    }
    const initial = await owner.api.workspace.listFiles({ sessionId: id });
    expect(initial.files).toHaveLength(200);
    expect(
      initial.files.some((file) => file.path === "OldTarget.ts"),
    ).toBeFalse();
    const filtered = await owner.api.workspace.listFiles({
      sessionId: id,
      query: "oldtarget",
    });
    expect(filtered.files).toMatchObject([{ path: "OldTarget.ts" }]);
    expect(
      (await owner.api.workspace.listFiles({ sessionId: id, query: "missing" }))
        .files,
    ).toEqual([]);
    expect(
      await rpcCode(
        other.api.workspace.listFiles({
          sessionId: id,
          query: "oldtarget",
        }),
      ),
    ).toBe(Code.NotFound);
  });

  test("selects and switches server directories remotely", async () => {
    const owner = newUser();
    const other = newUser();
    const directory = await fs.mkdtemp(join(tmpdir(), "euler-directory-test-"));
    roots.push(directory);
    const secondDirectory = join(directory, "second");
    await fs.mkdir(secondDirectory);
    await fs.writeFile(join(directory, "file.txt"), "file");
    const { id } = await owner.api.sessions.createSession({});
    const select = (path: string, api = owner.api) =>
      api.workspace.selectDirectory({ sessionId: id, path });
    for (const path of [
      "",
      "relative/path",
      join(directory, "missing"),
      join(directory, "file.txt"),
    ])
      expect(await rpcCode(select(path))).toBe(Code.InvalidArgument);
    expect(await rpcCode(select(directory, other.api))).toBe(Code.NotFound);
    for (const path of [directory, secondDirectory]) {
      const { workspace } = await select(path);
      expect(workspace?.kind).toMatchObject({
        case: "local",
        value: { path: await fs.realpath(path) },
      });
    }
    const active = spyOn(agentRuntime, "busy").mockReturnValue(true);
    try {
      expect(await rpcCode(select(directory))).toBe(Code.FailedPrecondition);
    } finally {
      active.mockRestore();
    }
    expect(
      workspaceService.presentation(getSessionById(owner.id, id)!),
    ).toMatchObject({
      kind: "local",
      path: await fs.realpath(secondDirectory),
    });
    const returned = await owner.api.workspace.useSandbox({ sessionId: id });
    expect(returned.workspace?.kind.case).toBe("sandbox");
  });

  test("returning to the private workspace records only actual transitions", async () => {
    const owner = newUser();
    const { id: sessionId } = await owner.api.sessions.createSession({});
    const returnToSandbox = () => owner.api.workspace.useSandbox({ sessionId });
    const history = async () =>
      (await owner.api.sessions.getSession({ id: sessionId })).session?.history;
    await returnToSandbox();
    expect(await history()).toEqual([]);

    patchSessionRow(owner.id, sessionId, {
      workspace_kind: "local",
      session_directory: tmpdir(),
    });
    await Promise.all([returnToSandbox(), returnToSandbox()]);
    await returnToSandbox();
    expect(await history()).toMatchObject([
      {
        role: Message_Role.EVENT,
        content: "Returned to the private workspace",
      },
    ]);
    expect(getSessionById(owner.id, sessionId)?.workspace_kind).toBe("sandbox");
  });

  test("reading a chat's files does not create its sandbox", async () => {
    const owner = newUser();
    const { id: sessionId } = await owner.api.sessions.createSession({});
    expect((await owner.api.workspace.listFiles({ sessionId })).files).toEqual(
      [],
    );
    expect(
      (await owner.api.workspace.listArtifacts({ sessionId })).entries,
    ).toEqual([]);
    for (const read of [
      owner.api.workspace.listArtifacts({ sessionId, path: "docs" }),
      owner.api.workspace.previewArtifact({ sessionId, path: "notes.md" }),
      download(owner.api, sessionId, "notes.md"),
    ])
      expect(await rpcCode(read)).toBe(Code.InvalidArgument);
    expect(
      await fs.exists(workspaceService.retainedPath(owner.id, sessionId)),
    ).toBe(false);
  });

  test("deleting a local-workspace chat leaves the directory untouched", async () => {
    const owner = newUser();
    const localDirectory = await fs.mkdtemp(
      join(tmpdir(), "euler-local-delete-test-"),
    );
    roots.push(localDirectory);
    const localFile = join(localDirectory, "keep.txt");
    await fs.writeFile(localFile, "keep");
    const { id: sessionId } = await owner.api.sessions.createSession({});
    patchSessionRow(owner.id, sessionId, {
      workspace_kind: "local",
      session_directory: localDirectory,
    });
    await owner.api.sessions.deleteSession({ id: sessionId });
    expect(await fs.readFile(localFile, "utf8")).toBe("keep");
  });

  test("a linked sandbox survives until the last chat using it is gone", async () => {
    const owner = newUser();
    const createSession = async () =>
      (await owner.api.sessions.createSession({})).id;
    const link = (id: string, sourceSessionId: string) =>
      owner.api.workspace.linkWorkspace({ sessionId: id, sourceSessionId });
    const [a, b, c] = [
      await createSession(),
      await createSession(),
      await createSession(),
    ];
    const original = await workspaceService.resolveSession(
      getSessionById(owner.id, a)!,
    );
    const file = join(original.hostPath, "notes.txt");
    await fs.writeFile(file, "linked");

    expect(await rpcCode(link(a, a))).toBe(Code.InvalidArgument);
    const linked = await link(b, a);
    expect(linked.workspace?.kind).toMatchObject({
      case: "sandbox",
      value: { linked: { workspaceId: a, sessionId: a } },
    });
    expect(
      (await workspaceService.resolveSession(getSessionById(owner.id, b)!))
        .hostPath,
    ).toBe(original.hostPath);
    // Linking to B joins the sandbox B works in rather than chaining to B.
    await link(c, b);
    expect(getSessionById(owner.id, c)?.linked_workspace_id).toBe(a);

    await owner.api.sessions.deleteSession({ id: a });
    expect(await fs.readFile(file, "utf8")).toBe("linked");
    const { session } = await owner.api.sessions.getSession({ id: b });
    // With A gone, B is shown as linked to C, which still uses the sandbox.
    expect(session?.workspace?.kind).toMatchObject({
      value: { linked: { workspaceId: a, sessionId: c } },
    });

    await owner.api.workspace.useSandbox({ sessionId: b });
    expect(getSessionById(owner.id, b)?.linked_workspace_id).toBeNull();
    expect(await fs.readFile(file, "utf8")).toBe("linked");

    // The last reference switching away releases the orphaned sandbox.
    const localDirectory = await fs.mkdtemp(
      join(tmpdir(), "euler-link-release-test-"),
    );
    roots.push(localDirectory);
    await owner.api.workspace.selectDirectory({
      sessionId: c,
      path: localDirectory,
    });
    expect(await fs.exists(original.hostPath)).toBeFalse();

    // Deleting the last linked chat also trashes the sandbox.
    const d = await createSession();
    const e = await createSession();
    const secondSandbox = await workspaceService.resolveSession(
      getSessionById(owner.id, d)!,
    );
    await link(e, d);
    for (const id of [d, e]) {
      await owner.api.sessions.deleteSession({ id });
      expect(await fs.exists(secondSandbox.hostPath)).toBe(id === d);
    }
  });

  test("linking refuses local chats and busy chats", async () => {
    const owner = newUser();
    const { id: a } = await owner.api.sessions.createSession({});
    const { id: b } = await owner.api.sessions.createSession({});
    const link = () =>
      owner.api.workspace.linkWorkspace({ sessionId: b, sourceSessionId: a });
    const active = spyOn(agentRuntime, "busy").mockReturnValue(true);
    try {
      expect(await rpcCode(link())).toBe(Code.FailedPrecondition);
    } finally {
      active.mockRestore();
    }
    patchSessionRow(owner.id, a, {
      workspace_kind: "local",
      session_directory: tmpdir(),
    });
    expect(await rpcCode(link())).toBe(Code.InvalidArgument);
    expect(getSessionById(owner.id, b)?.linked_workspace_id).toBeNull();
  });

  for (const swap of ["file", "parent"] as const) {
    test(`download pins the ${swap} during replacement`, async () => {
      const owner = newUser();
      const outside = await fs.mkdtemp(join(tmpdir(), "euler-download-race-"));
      roots.push(outside);
      await fs.writeFile(join(outside, "output.txt"), "outside secret");
      const { id } = await owner.api.sessions.createSession({});
      const workspace = await workspaceService.resolveSession(
        getSessionById(owner.id, id)!,
      );
      const parent = join(workspace.hostPath, "parent");
      await fs.mkdir(parent);
      await fs.writeFile(join(parent, "output.txt"), "workspace output");
      const originalOpen = fs.open.bind(fs);
      let replaced = false;
      const open = spyOn(fs, "open").mockImplementation(
        async (path, flags, mode) => {
          const handle = await originalOpen(path, flags, mode);
          if (
            !replaced &&
            String(path).endsWith(swap === "parent" ? "/parent" : "/output.txt")
          ) {
            replaced = true;
            const target =
              swap === "parent" ? parent : join(parent, "output.txt");
            await fs.rename(target, `${target}.original`);
            await fs.symlink(
              swap === "parent" ? outside : join(outside, "output.txt"),
              target,
            );
          }
          return handle;
        },
      );
      try {
        expect(await download(owner.api, id, "parent/output.txt")).toBe(
          "workspace output",
        );
        expect(replaced).toBeTrue();
        expect(
          await rpcCode(download(owner.api, id, "parent/output.txt")),
        ).toBe(Code.InvalidArgument);
      } finally {
        open.mockRestore();
      }
    });
  }
});

describe("revealing files", () => {
  test("only callers on the server's machine pass, even through a proxy", () => {
    expect(isLoopbackRequest("127.0.0.1", undefined)).toBeTrue();
    expect(isLoopbackRequest("::1", undefined)).toBeTrue();
    expect(isLoopbackRequest("100.64.0.2", undefined)).toBeFalse();
    // The Vite proxy connects from loopback and appends its client last.
    expect(isLoopbackRequest("127.0.0.1", "127.0.0.1")).toBeTrue();
    expect(isLoopbackRequest("127.0.0.1", "100.64.0.2")).toBeFalse();
    // A spoofed first hop does not help a tailnet client.
    expect(isLoopbackRequest("127.0.0.1", "127.0.0.1, 100.64.0.2")).toBeFalse();
    expect(isLoopbackRequest("100.64.0.2", "127.0.0.1")).toBeFalse();
  });

  test("RevealFile refuses a request a proxy forwarded from another machine", async () => {
    const owner = newUser();
    const { id: sessionId } = await owner.api.sessions.createSession({});
    patchSessionRow(owner.id, sessionId, {
      workspace_kind: "local",
      session_directory: tmpdir(),
    });
    const { url, close } = await startTestServer();
    const client = (forwardedFor?: string) =>
      createClient(
        WorkspaceRpcService,
        createConnectTransport({
          baseUrl: `${url}/api/rpc`,
          httpVersion: "1.1",
          interceptors: [
            (next) => (request) => {
              request.header.set(USER_ID_HEADER, owner.id);
              if (forwardedFor)
                request.header.set("x-forwarded-for", forwardedFor);
              return next(request);
            },
          ],
        }),
      );
    try {
      expect(
        await rpcCode(
          client("100.64.0.2").revealFile({ sessionId, path: "missing.txt" }),
        ),
      ).toBe(Code.PermissionDenied);
      // A local caller gets past the check to the path validation.
      expect(
        await rpcCode(client().revealFile({ sessionId, path: "missing.txt" })),
      ).toBe(Code.InvalidArgument);
    } finally {
      await close();
    }
  });
});
