import "../requireLinux";
import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverToolchains } from "../../../src/sandbox/toolchains";
import { useProcessEnv } from "../../support/env";

test("discovery skips script shims and finds a real runtime later on PATH", async () => {
  let root: string | undefined;
  try {
    root = await mkdtemp(join(tmpdir(), "euler-toolchains-"));
    const shims = join(root, "shims");
    const binaries = join(root, "binaries");
    await mkdir(shims);
    await mkdir(binaries);
    await writeFile(
      join(shims, "node"),
      '#!/bin/sh\nexec ~/.runtime-manager/node "$@"\n',
    );
    await chmod(join(shims, "node"), 0o755);
    await symlink(process.execPath, join(binaries, "node"));

    useProcessEnv("PATH", `${shims}:${binaries}`);
    expect(
      discoverToolchains().find((tool) => tool.name === "node")?.path,
    ).toBe(await realpath(process.execPath));
  } finally {
    if (root) await rm(root, { recursive: true, force: true });
  }
});
