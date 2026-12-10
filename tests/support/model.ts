import { setOpenRouterApiKey } from "../../src/db";
import { setOpenRouterModelEnabled } from "../../src/db/openrouter";
import type { Gate } from "./gate";
import { net } from "./net";

export const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=";
export const TINY_PNG_BYTES = Buffer.from(TINY_PNG_BASE64, "base64");

export const SCRIPTED_MODEL_SLUG = "test/scripted";
export const SCRIPTED_MODEL_ID = `openrouter:${SCRIPTED_MODEL_SLUG}`;

export type ToolCall = {
  name: string;
  args: Record<string, unknown>;
  id?: string;
};

export type UsageSpec = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  cost?: number;
  prompt_tokens_details?: { cached_tokens?: number };
};

export type Turn =
  | {
      text: string | Array<string | Gate>;
      reasoning?: string;
      reasoningDetails?: unknown[];
      usage?: UsageSpec;
    }
  | {
      tools: ToolCall[];
      reasoning?: string;
      reasoningDetails?: unknown[];
      usage?: UsageSpec;
    }
  | { status: 400 | 401 | 403 | 429 | 500 | 503; message?: string }
  | { sse: Array<string | Gate> };

export type WireMessage = {
  role: string;
  content: unknown;
  tool_call_id?: string;
  tool_calls?: Array<{
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
};

export type ChatCompletionBody = {
  model: string;
  messages: WireMessage[];
  tools?: Array<{ function?: { name?: string } }>;
  reasoning?: Record<string, unknown>;
  stream?: boolean;
  [key: string]: unknown;
};

export interface CompletionRequest {
  readonly body: ChatCompletionBody;
  readonly headers: Headers;
  readonly isMain: boolean;
  readonly last: WireMessage;
  readonly lastUserText: string | undefined;
  called(tool: string): boolean;
}

export interface ScriptedModel {
  readonly id: string;
  readonly slug: string;
  /** Queue replies consumed in FIFO order. */
  reply(...turns: Turn[]): void;
  /** Fallback dynamic script for concurrent agents when the queue is empty. */
  respond(fn: (req: CompletionRequest) => Turn): void;
  readonly requests: readonly CompletionRequest[];
  nextRequest(): Promise<CompletionRequest>;
}

function isGate(value: unknown): value is Gate {
  return (
    typeof value === "object" &&
    value !== null &&
    "wait" in value &&
    typeof (value as Gate).wait === "function"
  );
}

function sseChunk(
  delta: Record<string, unknown>,
  finishReason: string | null = null,
  usage?: UsageSpec,
): string {
  const payload: Record<string, unknown> = {
    id: "gen-scripted",
    object: "chat.completion.chunk",
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
  if (usage) payload.usage = usage;
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function buildStreamResponse(
  frames: Array<string | Gate>,
  signal?: AbortSignal | null,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const closeError = (error: unknown) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(error);
        } catch {
          // Stream already closed/errored.
        }
      };

      const onAbort = () => {
        closeError(
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException("Aborted", "AbortError"),
        );
      };

      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });

      try {
        controller.enqueue(encoder.encode(": OPENROUTER PROCESSING\n\n"));
        for (const frame of frames) {
          if (closed || signal?.aborted) return;
          if (isGate(frame)) {
            await frame.wait(signal);
          } else {
            controller.enqueue(encoder.encode(frame));
          }
        }
        if (!closed && !signal?.aborted) {
          closed = true;
          controller.close();
        }
      } catch (error) {
        closeError(error);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
    },
    cancel() {
      // Signal handling cleans up any pending gate wait.
    },
  });

  return new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

function turnToResponse(turn: Turn, signal?: AbortSignal | null): Response {
  if ("status" in turn) {
    return Response.json(
      { error: { message: turn.message ?? `HTTP ${turn.status}` } },
      { status: turn.status },
    );
  }
  if ("sse" in turn) {
    return buildStreamResponse(turn.sse, signal);
  }
  if ("tools" in turn) {
    const frames: Array<string | Gate> = [];
    if (turn.reasoning) frames.push(sseChunk({ reasoning: turn.reasoning }));
    if (turn.reasoningDetails) {
      frames.push(sseChunk({ reasoning_details: turn.reasoningDetails }));
    }
    frames.push(
      sseChunk(
        {
          tool_calls: turn.tools.map((call, index) => ({
            index,
            id: call.id ?? `call_${index + 1}`,
            type: "function",
            function: {
              name: call.name,
              arguments: JSON.stringify(call.args),
            },
          })),
        },
        "tool_calls",
        turn.usage,
      ),
    );
    frames.push("data: [DONE]\n\n");
    return buildStreamResponse(frames, signal);
  }

  const parts = Array.isArray(turn.text) ? turn.text : [turn.text];
  const frames: Array<string | Gate> = [];
  if (turn.reasoning) frames.push(sseChunk({ reasoning: turn.reasoning }));
  if (turn.reasoningDetails) {
    frames.push(sseChunk({ reasoning_details: turn.reasoningDetails }));
  }
  for (const part of parts) {
    if (isGate(part)) frames.push(part);
    else frames.push(sseChunk({ content: part }));
  }
  frames.push(sseChunk({}, "stop", turn.usage));
  frames.push("data: [DONE]\n\n");
  return buildStreamResponse(frames, signal);
}

function messageText(content: unknown): string {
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

/**
 * Registers OpenRouter chat-completion and catalog routes on `net`, sets a test
 * API key, and enables `openrouter:test/scripted` by default.
 */
export function useScriptedModel(options?: {
  slug?: string;
  apiKey?: string;
  configureKey?: boolean;
  extraCatalogModels?: Array<Record<string, unknown>>;
}): ScriptedModel {
  const slug = options?.slug ?? SCRIPTED_MODEL_SLUG;
  const id = `openrouter:${slug}`;
  if (options?.configureKey !== false) {
    setOpenRouterApiKey(options?.apiKey ?? "sk-or-test");
    setOpenRouterModelEnabled(
      {
        route: slug,
        publisherId: slug.split("/")[0] ?? "test",
        name: "Scripted Model",
        created: 1700000000,
      },
      true,
    );
  }

  const queue: Turn[] = [];
  let responder: ((req: CompletionRequest) => Turn) | null = null;
  const requests: CompletionRequest[] = [];
  const unseenRequests: CompletionRequest[] = [];
  const requestWaiters: Array<(req: CompletionRequest) => void> = [];

  net.json("https://openrouter.ai/api/v1/models", {
    data: [
      {
        id: slug,
        name: "Test: Scripted Model",
        created: 1700000000,
        supported_parameters: ["tools", "reasoning"],
        context_length: 128000,
        pricing: { prompt: "0.000001", completion: "0.000002" },
        architecture: {
          input_modalities: ["text", "image"],
          output_modalities: ["text"],
        },
      },
      ...(options?.extraCatalogModels ?? []),
    ],
  });

  net.on(
    (url) =>
      url.href.includes("openrouter.ai/api/v1/chat/completions") ||
      url.href === "https://ai-gateway.vercel.sh/v1/chat/completions",
    (req) => {
      const body = req.json<ChatCompletionBody>();
      const messages = body.messages ?? [];
      const last = messages.at(-1) ?? { role: "user", content: "" };
      const lastUser = messages.findLast((m) => {
        if (m.role !== "user") return false;
        const text = messageText(m.content);
        return text.length > 0 && !text.startsWith("<");
      });
      const toolNames = new Set(
        (body.tools ?? []).map((t) => t.function?.name).filter(Boolean),
      );

      const captured: CompletionRequest = {
        body,
        headers: req.headers,
        isMain: toolNames.has("spawn_agent"),
        last,
        lastUserText: lastUser ? messageText(lastUser.content) : undefined,
        called(tool: string) {
          return messages.some(
            (m) =>
              m.role === "assistant" &&
              (m.tool_calls ?? []).some((tc) => tc.function?.name === tool),
          );
        },
      };

      requests.push(captured);
      const waiter = requestWaiters.shift();
      if (waiter) waiter(captured);
      else unseenRequests.push(captured);

      const nextTurn = queue.shift() ?? responder?.(captured);
      if (!nextTurn) {
        throw new Error(
          `ScriptedModel received unexpected request #${requests.length} (last ${last.role}: ${JSON.stringify(last.content).slice(0, 120)})`,
        );
      }
      return turnToResponse(nextTurn, req.signal);
    },
  );

  return {
    id,
    slug,
    reply(...turns: Turn[]) {
      queue.push(...turns);
    },
    respond(fn: (req: CompletionRequest) => Turn) {
      responder = fn;
    },
    requests,
    nextRequest(): Promise<CompletionRequest> {
      const queued = unseenRequests.shift();
      if (queued) return Promise.resolve(queued);
      return new Promise<CompletionRequest>((resolve) => {
        requestWaiters.push(resolve);
      });
    },
  };
}
