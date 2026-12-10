import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DescService } from "@bufbuild/protobuf";
import { type Client, createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-node";
import type { Page } from "@playwright/test";

export const FIXTURE_MODEL = "openrouter:openai/gpt-5.6-terra";

export interface FixtureBackend {
  readonly apiUrl: string;
  readonly controlUrl: string;
  useInPage(page: Page): Promise<void>;
  client<T extends DescService>(service: T, user: string): Client<T>;
  waitForGate(name: string): Promise<void>;
  openGate(name: string): Promise<void>;
  waitForJob(key: string): Promise<{ key: string; command: string }>;
  jobStdout(key: string, text: string): Promise<void>;
  jobExit(key: string, code?: number): Promise<void>;
  waitForJobCancelled(key: string): Promise<void>;
  stop(): Promise<void>;
}

async function controlPost<T = unknown>(
  controlUrl: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${controlUrl}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(
      `Fixture control ${path} failed (${response.status}): ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
}

/** Spawns an isolated `tests/fixture-server/main.ts` backend on port 0. */
export async function startFixtureBackend(): Promise<FixtureBackend> {
  const dataRoot = mkdtempSync(join(tmpdir(), "euler-pw-fixture-"));
  const child = spawn("bun", ["tests/fixture-server/main.ts", "--port", "0"], {
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      EULER_DATA_ROOT: dataRoot,
      JOB_FIXTURE_PORT: "0",
    },
  });

  let stderrBuf = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBuf += chunk.toString();
  });

  const exited = new Promise<number | null>((resolve) => {
    child.once("close", (code) => resolve(code));
  });

  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
        }
      }, 2000);
      await exited;
      clearTimeout(killTimer);
    }
    rmSync(dataRoot, { recursive: true, force: true });
  };

  let readyInfo: { api: string; control: string };
  try {
    readyInfo = await new Promise<{ api: string; control: string }>(
      (resolve, reject) => {
        let stdoutBuf = "";
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `Fixture server failed to become ready.\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
            ),
          );
        }, 15_000);

        const onData = (chunk: Buffer) => {
          stdoutBuf += chunk.toString();
          for (const line of stdoutBuf.split("\n")) {
            if (line.startsWith("READY ")) {
              try {
                const parsed = JSON.parse(line.slice("READY ".length)) as {
                  api: string;
                  control: string;
                };
                cleanup();
                resolve(parsed);
                return;
              } catch (error) {
                cleanup();
                reject(error);
                return;
              }
            }
          }
        };

        const onError = (error: Error) => {
          cleanup();
          reject(error);
        };

        const onClose = (code: number | null) => {
          cleanup();
          reject(
            new Error(
              `Fixture server exited early (${code}).\nstdout:\n${stdoutBuf}\nstderr:\n${stderrBuf}`,
            ),
          );
        };

        const cleanup = () => {
          clearTimeout(timer);
          child.stdout.off("data", onData);
          child.off("error", onError);
          child.off("close", onClose);
        };

        child.stdout.on("data", onData);
        child.once("error", onError);
        child.once("close", onClose);
      },
    );
  } catch (error) {
    await stop();
    throw error;
  }

  return {
    apiUrl: readyInfo.api,
    controlUrl: readyInfo.control,
    async useInPage(page: Page) {
      await page.route("**/api/**", (route) => {
        const url = new URL(route.request().url());
        return route.continue({
          url: `${readyInfo.api}${url.pathname}${url.search}`,
        });
      });
    },
    client<T extends DescService>(service: T, user: string): Client<T> {
      return createClient(
        service,
        createConnectTransport({
          baseUrl: `${readyInfo.api}/api/rpc`,
          httpVersion: "1.1",
          interceptors: [
            (next) => (request) => {
              request.header.set("x-euler-user-id", user);
              return next(request);
            },
          ],
        }),
      );
    },
    waitForGate(name: string) {
      return controlPost<void>(
        readyInfo.control,
        `/gates/${encodeURIComponent(name)}/wait`,
      );
    },
    openGate(name: string) {
      return controlPost<void>(
        readyInfo.control,
        `/gates/${encodeURIComponent(name)}/open`,
      );
    },
    waitForJob(key: string) {
      return controlPost<{ key: string; command: string }>(
        readyInfo.control,
        `/jobs/${encodeURIComponent(key)}/wait`,
      );
    },
    jobStdout(key: string, text: string) {
      return controlPost<void>(
        readyInfo.control,
        `/jobs/${encodeURIComponent(key)}/stdout`,
        { text },
      );
    },
    jobExit(key: string, code = 0) {
      return controlPost<void>(
        readyInfo.control,
        `/jobs/${encodeURIComponent(key)}/exit`,
        { code },
      );
    },
    async waitForJobCancelled(key: string) {
      await controlPost(
        readyInfo.control,
        `/jobs/${encodeURIComponent(key)}/cancelled`,
      );
    },
    stop,
  };
}
