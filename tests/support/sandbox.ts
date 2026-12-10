import type { Capability } from "../../src/features/Feature";
import {
  type SandboxExecution,
  type SandboxRunOptions,
  type SandboxRunResult,
  sandboxRunner,
} from "../../src/sandbox/SandboxRunner";

export interface FakeRun {
  readonly command: string;
  readonly options: SandboxRunOptions;
  stdout(text: string): void;
  stderr(text: string): void;
  exit(code?: number, truncated?: boolean): void;
  readonly cancelled: Promise<void>;
  readonly isCancelled: boolean;
}

export interface FakeSandbox {
  capability: Capability;
  readonly runs: readonly FakeRun[];
  nextRun(): Promise<FakeRun>;
}

export type FakeSandboxReply = {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  truncated?: boolean;
};

const originalCapability = sandboxRunner.capability.bind(sandboxRunner);
const originalSpawn = sandboxRunner.spawn.bind(sandboxRunner);

/** Restores `sandboxRunner` to its real implementation. Called in `afterEach`. */
export function restoreSandbox(): void {
  sandboxRunner.capability = originalCapability;
  sandboxRunner.spawn = originalSpawn;
}

/**
 * Replaces `sandboxRunner`'s `capability()` and `spawn()` (automatically
 * restored by `restoreSandbox()` in `afterEach`).
 * Without `reply`, every run stays open until the test calls `run.exit()` or cancels it.
 */
export function useFakeSandbox(options?: {
  capability?: Capability;
  reply?: (
    command: string,
    runOptions: SandboxRunOptions,
  ) => FakeSandboxReply | undefined;
}): FakeSandbox {
  let capability: Capability = options?.capability ?? { capable: true };
  const runs: FakeRun[] = [];
  const unseenRuns: FakeRun[] = [];
  const runWaiters: Array<(run: FakeRun) => void> = [];

  sandboxRunner.capability = async () => capability;
  sandboxRunner.spawn = async (
    runOptions: SandboxRunOptions,
  ): Promise<SandboxExecution> => {
    if (!capability.capable) {
      throw new Error(capability.reason ?? "Shell tools are disabled");
    }

    const completion = Promise.withResolvers<SandboxRunResult>();
    const cancelledDeferred = Promise.withResolvers<void>();
    let stdoutBuf = "";
    let stderrBuf = "";
    let settled = false;
    let isCancelled = false;

    const finish = (code: number | null, truncated = false) => {
      if (settled) return;
      settled = true;
      completion.resolve({
        stdout: stdoutBuf,
        stderr: stderrBuf,
        exitCode: code,
        truncated,
      });
    };

    const cancel = async () => {
      if (!isCancelled) {
        isCancelled = true;
        cancelledDeferred.resolve();
      }
      finish(null);
    };

    if (runOptions.signal) {
      if (runOptions.signal.aborted) {
        void cancel();
      } else {
        runOptions.signal.addEventListener(
          "abort",
          () => {
            void cancel();
          },
          { once: true },
        );
      }
    }

    const run: FakeRun = {
      command: runOptions.command,
      options: runOptions,
      cancelled: cancelledDeferred.promise,
      get isCancelled() {
        return isCancelled;
      },
      stdout(text: string) {
        stdoutBuf += text;
        runOptions.emitOutput?.({ channel: "stdout", text });
      },
      stderr(text: string) {
        stderrBuf += text;
        runOptions.emitOutput?.({ channel: "stderr", text });
      },
      exit(code = 0, truncated = false) {
        finish(code, truncated);
      },
    };

    runs.push(run);
    const waiter = runWaiters.shift();
    if (waiter) waiter(run);
    else unseenRuns.push(run);

    const immediate = options?.reply?.(runOptions.command, runOptions);
    if (immediate) {
      if (immediate.stdout) run.stdout(immediate.stdout);
      if (immediate.stderr) run.stderr(immediate.stderr);
      run.exit(immediate.exitCode ?? 0, immediate.truncated ?? false);
    }

    return { completion: completion.promise, cancel };
  };

  return {
    get capability() {
      return capability;
    },
    set capability(next: Capability) {
      capability = next;
    },
    runs,
    nextRun(): Promise<FakeRun> {
      const queued = unseenRuns.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<FakeRun>((resolve) => {
        runWaiters.push(resolve);
      });
    },
  };
}
