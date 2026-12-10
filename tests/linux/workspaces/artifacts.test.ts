import "../requireLinux";
import { afterEach, expect, test } from "bun:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSessionById, patchSessionRow } from "../../../src/db";
import { ArtifactEntry_Kind } from "../../../src/gen/euler/v1/workspace_pb";
import {
  WorkspaceService,
  workspaceService,
} from "../../../src/workspaces/WorkspaceService";
import {
  listArtifactDirectory,
  readArtifactPreview,
} from "../../../src/workspaces/artifacts";
import { type Api, Code, rpcCode, rpcError } from "../../support/rpc";
import { newUser } from "../../support/users";

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots
      .splice(0)
      .map((root) => fs.rm(root, { recursive: true, force: true })),
  );
});

async function fixture() {
  const root = await fs.mkdtemp(join(tmpdir(), "artifacts-"));
  roots.push(root);
  const service = new WorkspaceService(root);
  return {
    service,
    workspace: await service.provisionRetained("owner", "chat"),
  };
}

/** Collects a DownloadFile stream into its info and bytes. */
async function download(api: Api, sessionId: string, path: string) {
  let name = "";
  const chunks: Uint8Array[] = [];
  for await (const { part } of api.workspace.downloadFile({
    sessionId,
    path,
  })) {
    if (part.case === "info") name = part.value.name;
    if (part.case === "chunk") chunks.push(part.value);
  }
  return { name, bytes: Buffer.concat(chunks) };
}

test("artifact tree lists empty directories and respects ignores without traversing children", async () => {
  const { service, workspace } = await fixture();
  await fs.mkdir(join(workspace.hostPath, "empty"));
  await fs.mkdir(join(workspace.hostPath, "node_modules"));
  await service.writeFile(workspace, ".gitignore", "secret.txt");
  await service.writeFile(workspace, "secret.txt", "hidden");
  await service.writeFile(workspace, "readme.md", "# Hello");
  const entries = await listArtifactDirectory(service, workspace, ".");
  expect(entries.map((entry) => entry.name)).toEqual([
    "empty",
    ".gitignore",
    "readme.md",
  ]);
  expect(await listArtifactDirectory(service, workspace, "empty")).toEqual([]);
  expect(await readArtifactPreview(service, workspace, "readme.md")).toEqual({
    kind: "text",
    path: "readme.md",
    content: "# Hello",
  });
});

test("artifact reads reject traversal, symlinks, binary and oversized files", async () => {
  const { service, workspace } = await fixture();
  await fs.symlink("/etc/passwd", join(workspace.hostPath, "link"));
  await service.writeFile(workspace, "binary", "\u0000");
  await service.writeFile(workspace, "large", "a".repeat(1024 * 1024 + 1));
  for (const path of ["../escape", "link", "binary", "large", "."])
    await expect(
      readArtifactPreview(service, workspace, path),
    ).rejects.toThrow();
  await expect(
    listArtifactDirectory(service, workspace, "../"),
  ).rejects.toThrow();
});

test("image previews preserve bytes, use an explicit media type, and enforce their own size limit", async () => {
  const { service, workspace } = await fixture();
  const image = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aD1sAAAAASUVORK5CYII=",
    "base64",
  );
  await fs.writeFile(join(workspace.hostPath, "image.PNG"), image);
  expect(await readArtifactPreview(service, workspace, "image.PNG")).toEqual({
    kind: "image",
    path: "image.PNG",
    mediaType: "image/png",
    data: new Uint8Array(image),
  });
  await fs.writeFile(
    join(workspace.hostPath, "huge.png"),
    Buffer.alloc(10 * 1024 * 1024 + 1),
  );
  await expect(
    readArtifactPreview(service, workspace, "huge.png"),
  ).rejects.toThrow("10 MB");
  await service.writeFile(
    workspace,
    "safe.svg",
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  expect(
    await readArtifactPreview(service, workspace, "safe.svg"),
  ).toMatchObject({ kind: "image", mediaType: "image/svg+xml" });
  await fs.symlink("/etc/passwd", join(workspace.hostPath, "escape.png"));
  await expect(
    readArtifactPreview(service, workspace, "escape.png"),
  ).rejects.toThrow();
});

test("artifact API scopes files to their owner", async () => {
  const owner = newUser();
  const other = newUser();
  const { id } = await owner.api.sessions.createSession({});
  const workspace = await workspaceService.resolveSession(
    getSessionById(owner.id, id)!,
  );
  await workspaceService.writeFile(workspace, "notes.md", "# Notes");
  const tree = await owner.api.workspace.listArtifacts({
    sessionId: id,
    path: ".",
  });
  expect(tree.entries).toMatchObject([
    { name: "notes.md", kind: ArtifactEntry_Kind.FILE },
  ]);
  const { preview } = await owner.api.workspace.previewArtifact({
    sessionId: id,
    path: "notes.md",
  });
  expect(preview).toMatchObject({
    path: "notes.md",
    content: { case: "text", value: "# Notes" },
  });
  expect(await download(owner.api, id, "notes.md")).toEqual({
    name: "notes.md",
    bytes: Buffer.from("# Notes"),
  });
  // Downloading preserves binary bytes and works in a local directory too.
  const binary = Buffer.from([0, 255, 128, 1]);
  await fs.writeFile(join(workspace.hostPath, "file.bin"), binary);
  patchSessionRow(owner.id, id, {
    workspace_kind: "local",
    session_directory: workspace.hostPath,
  });
  expect((await download(owner.api, id, "file.bin")).bytes).toEqual(binary);
  // Files larger than one chunk arrive whole and in order.
  const large = Buffer.alloc(200 * 1024, 7);
  large.writeUInt32BE(0xdeadbeef, large.length - 4);
  await fs.writeFile(join(workspace.hostPath, "large.bin"), large);
  expect((await download(owner.api, id, "large.bin")).bytes).toEqual(large);

  for (const call of [
    other.api.workspace.listArtifacts({ sessionId: id, path: "." }),
    other.api.workspace.previewArtifact({ sessionId: id, path: "notes.md" }),
    download(other.api, id, "notes.md"),
  ])
    expect(await rpcCode(call)).toBe(Code.NotFound);
  expect(
    await rpcCode(
      owner.api.workspace.previewArtifact({
        sessionId: id,
        path: "../outside",
      }),
    ),
  ).toBe(Code.InvalidArgument);
  const missing = await rpcError(
    owner.api.workspace.previewArtifact({
      sessionId: id,
      path: "docs/missing.md",
    }),
  );
  expect(missing.code).toBe(Code.InvalidArgument);
  expect(missing.rawMessage).toBe("Path does not exist: docs/missing.md");
  expect(await rpcCode(download(owner.api, id, "../outside"))).toBe(
    Code.InvalidArgument,
  );
});
