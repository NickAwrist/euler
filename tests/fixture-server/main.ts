import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

function parsePortArg(argv: string[]): number {
  const index = argv.indexOf("--port");
  if (index !== -1 && argv[index + 1] !== undefined) {
    return Number(argv[index + 1]);
  }
  return Number(process.env.JOB_FIXTURE_PORT ?? 0);
}

const requestedPort = parsePortArg(process.argv.slice(2));
const ownedDataRoot = process.env.EULER_DATA_ROOT
  ? null
  : mkdtempSync(join(tmpdir(), "euler-fixture-"));

process.env.EULER_DB_PATH = ":memory:";
process.env.EULER_DATA_ROOT =
  process.env.EULER_DATA_ROOT ??
  ownedDataRoot ??
  join(tmpdir(), "euler-fixture");
process.env.EULER_SERVE_FRONTEND = "false";
process.env.OPENROUTER_API_KEY = "";
process.env.EULER_OPENROUTER_API_KEY = "";
process.env.EULER_OLLAMA_HOST = "";
process.env.OLLAMA_HOST = "";

const { net } = await import("../support/net");
net.install();

const { gate } = await import("../support/gate");
const { useScriptedModel } = await import("../support/model");
const { useFakeSandbox } = await import("../support/sandbox");
const { app } = await import("../../src/app");

const gates = new Map<string, import("../support/gate").Gate<void>>();
function getGate(name: string): import("../support/gate").Gate<void> {
  let entry = gates.get(name);
  if (!entry) {
    entry = gate<void>();
    gates.set(name, entry);
  }
  return entry;
}

const gatedJobs = new Map<string, import("../support/sandbox").FakeRun>();
const jobWaiters = new Map<
  string,
  Array<(run: import("../support/sandbox").FakeRun) => void>
>();

const sandbox = useFakeSandbox({
  reply(command) {
    if (command.startsWith("gated-job:")) return undefined;
    return { stdout: `${command}\n`, exitCode: 0 };
  },
});

// Watch every spawned run and register gated jobs by command key.
void (async () => {
  while (true) {
    const run = await sandbox.nextRun();
    if (!run.command.startsWith("gated-job:")) continue;
    const key = run.command.slice("gated-job:".length);
    gatedJobs.set(key, run);
    const waiters = jobWaiters.get(key);
    if (waiters) {
      jobWaiters.delete(key);
      for (const resolve of waiters) resolve(run);
    }
  }
})();

function waitForGatedJob(key: string) {
  const existing = gatedJobs.get(key);
  if (existing) return Promise.resolve(existing);
  return new Promise<import("../support/sandbox").FakeRun>((resolve) => {
    const list = jobWaiters.get(key) ?? [];
    list.push(resolve);
    jobWaiters.set(key, list);
  });
}

const model = useScriptedModel({ slug: "openai/gpt-5.6-terra" });

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === "object" &&
        part !== null &&
        "text" in part &&
        typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : "",
      )
      .join("");
  }
  return "";
}

model.respond((req): import("../support/model").Turn => {
  const messages = req.body.messages ?? [];
  const lastAssistantIdx = messages.findLastIndex(
    (m) => m.role === "assistant",
  );
  const tail = messages.slice(lastAssistantIdx + 1);
  const tailTexts = tail.map((m) => textOf(m.content));

  if (!req.isMain) {
    const prompt = req.lastUserText ?? "";
    if (prompt.startsWith("research-gated:")) {
      const gateName = prompt.slice("research-gated:".length) || "subagent";
      return {
        text: ["", getGate(gateName), "Subagent findings: 42"],
      };
    }
    return { text: "42" };
  }

  if (tailTexts.some((t) => t.includes('kind="result"'))) {
    return { text: "Final answer from subagent: 42" };
  }

  if (tailTexts.some((t) => t.includes('kind="job"'))) {
    return { text: "The background job finished." };
  }

  const hasToolResult =
    tail.some((m) => m.role === "tool") ||
    tailTexts.some(
      (t) =>
        t.startsWith("<background_jobs>") ||
        t.startsWith("<background_agents>"),
    );

  if (hasToolResult) {
    const denied = tail.some(
      (m) =>
        m.role === "tool" && textOf(m.content).toLowerCase().includes("denied"),
    );
    if (denied) return { text: "Tool call was denied." };
    if (req.lastUserText?.startsWith("spawn-gated-agent")) {
      return { text: "Subagent started, working in background." };
    }
    if (req.lastUserText?.startsWith("run-gated-job")) {
      return { text: "Job started in background." };
    }
    return {
      text: "The script is running in the background. You can keep chatting.",
    };
  }

  const prompt = req.lastUserText ?? "";
  if (prompt.startsWith("spawn-gated-agent")) {
    const gateName = prompt.includes(":")
      ? prompt.slice(prompt.indexOf(":") + 1).trim()
      : "subagent";
    return {
      tools: [
        {
          name: "spawn_agent",
          args: {
            kind: "general",
            title: "Background Researcher",
            prompt: `research-gated:${gateName}`,
          },
        },
      ],
    };
  }

  if (prompt.startsWith("run-gated-job:")) {
    return {
      tools: [
        {
          name: "bash",
          args: {
            command: prompt.replace(/^run-/, ""),
            background: true,
          },
        },
      ],
    };
  }

  if (prompt.startsWith("command:")) {
    return {
      tools: [
        {
          name: "bash",
          args: {
            command: prompt.slice("command:".length).trim(),
            background: false,
          },
        },
      ],
    };
  }

  return { text: `Echo: ${prompt}` };
});

async function readJsonBody(
  req: import("node:http").IncomingMessage,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

const controlServer = createServer(async (req, res) => {
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  try {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const gateWaitMatch = /^\/gates\/([^/]+)\/wait$/.exec(url.pathname);
    if (req.method === "POST" && gateWaitMatch) {
      await getGate(decodeURIComponent(gateWaitMatch[1]!)).reached;
      return send(200, { ok: true });
    }
    const gateOpenMatch = /^\/gates\/([^/]+)\/open$/.exec(url.pathname);
    if (req.method === "POST" && gateOpenMatch) {
      const name = decodeURIComponent(gateOpenMatch[1]!);
      getGate(name).open(undefined);
      gates.delete(name);
      return send(200, { ok: true });
    }
    const jobWaitMatch = /^\/jobs\/([^/]+)\/wait$/.exec(url.pathname);
    if (req.method === "POST" && jobWaitMatch) {
      const key = decodeURIComponent(jobWaitMatch[1]!);
      const run = await waitForGatedJob(key);
      return send(200, { key, command: run.command });
    }
    const jobStdoutMatch = /^\/jobs\/([^/]+)\/stdout$/.exec(url.pathname);
    if (req.method === "POST" && jobStdoutMatch) {
      const run = await waitForGatedJob(decodeURIComponent(jobStdoutMatch[1]!));
      const body = await readJsonBody(req);
      run.stdout(String(body.text ?? ""));
      return send(200, { ok: true });
    }
    const jobExitMatch = /^\/jobs\/([^/]+)\/exit$/.exec(url.pathname);
    if (req.method === "POST" && jobExitMatch) {
      const key = decodeURIComponent(jobExitMatch[1]!);
      const run = await waitForGatedJob(key);
      const body = await readJsonBody(req);
      run.exit(typeof body.code === "number" ? body.code : 0);
      gatedJobs.delete(key);
      return send(200, { ok: true });
    }
    const jobCancelledMatch = /^\/jobs\/([^/]+)\/cancelled$/.exec(url.pathname);
    if (req.method === "POST" && jobCancelledMatch) {
      const key = decodeURIComponent(jobCancelledMatch[1]!);
      const run = await waitForGatedJob(key);
      await run.cancelled;
      gatedJobs.delete(key);
      return send(200, { cancelled: true });
    }
    send(404, { error: "Not found" });
  } catch (error) {
    send(500, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

const apiServer = await new Promise<ReturnType<typeof app.listen>>(
  (resolve, reject) => {
    const server = app.listen(requestedPort, "127.0.0.1", () =>
      resolve(server),
    );
    server.once("error", reject);
  },
);

await new Promise<void>((resolve, reject) => {
  controlServer.listen(0, "127.0.0.1", () => resolve());
  controlServer.once("error", reject);
});

const apiAddress = apiServer.address() as AddressInfo;
const controlAddress = controlServer.address() as AddressInfo;

console.log(
  `READY ${JSON.stringify({
    api: `http://127.0.0.1:${apiAddress.port}`,
    control: `http://127.0.0.1:${controlAddress.port}`,
  })}`,
);

function shutdown() {
  controlServer.close();
  controlServer.closeAllConnections();
  apiServer.close();
  apiServer.closeAllConnections();
  if (ownedDataRoot) {
    rmSync(ownedDataRoot, { recursive: true, force: true });
  }
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
