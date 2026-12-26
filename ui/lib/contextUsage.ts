import { MAIN_AGENT_NAME } from "../../src/agents/agentNames";
import { ModelProvider } from "../../src/gen/euler/v1/models_pb";
import { Step_Kind, Step_Status } from "../../src/gen/euler/v1/steps_pb";
import type { Message, ModelOption, Step } from "../types";

// The iPhone app applies the same thresholds and rules.
const SHOWN_FROM = 0.5;
const NEAR_LIMIT_FROM = 0.85;

export type ContextUsage = {
  used: number;
  limit: number;
  nearLimit: boolean;
};

type CallTokens = { input: number; output: number };

/** Tokens of a finished model call by the main agent, or null for other steps. */
function mainCallTokens(step: Step): CallTokens | null {
  if (
    step.kind !== Step_Kind.LLM_CALL ||
    step.status !== Step_Status.DONE ||
    (step.agentName && step.agentName !== MAIN_AGENT_NAME) ||
    step.metrics?.promptTokens === undefined
  )
    return null;
  return {
    input: step.metrics.promptTokens,
    output: step.metrics.outputTokens ?? 0,
  };
}

/**
 * How full the model's context is, or null below half or without a known limit.
 *
 * The latest call's input and output are what the next turn starts from. Ollama
 * drops old messages from a prompt that doesn't fit and reports only what is
 * left, so there the largest earlier input still in the chat counts too.
 */
export function contextUsage(
  messages: readonly Message[],
  liveSteps: readonly Step[],
  model: Pick<ModelOption, "provider" | "contextLimit"> | undefined,
): ContextUsage | null {
  const limit = model?.contextLimit;
  if (!limit) return null;
  const calls = [...messages.flatMap((message) => message.steps), ...liveSteps]
    .map(mainCallTokens)
    .filter((call) => call !== null);
  const latest = calls.at(-1);
  if (!latest) return null;
  let used = latest.input + latest.output;
  if (model.provider === ModelProvider.OLLAMA)
    for (const { input } of calls) used = Math.max(used, input);
  if (used / limit < SHOWN_FROM) return null;
  return { used, limit, nearLimit: used / limit >= NEAR_LIMIT_FROM };
}
