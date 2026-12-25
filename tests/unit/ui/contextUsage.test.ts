import { expect, test } from "bun:test";
import { type MessageInitShape, create } from "@bufbuild/protobuf";
import { MAIN_AGENT_NAME, SUBAGENT_NAME } from "../../../src/agents/agentNames";
import { ModelProvider } from "../../../src/gen/euler/v1/models_pb";
import {
  MessageSchema,
  Message_Role,
} from "../../../src/gen/euler/v1/sessions_pb";
import {
  StepSchema,
  Step_Kind,
  Step_Status,
} from "../../../src/gen/euler/v1/steps_pb";
import { contextUsage } from "../../../ui/lib/contextUsage";

type StepInit = Exclude<
  MessageInitShape<typeof StepSchema>,
  { $typeName: string }
>;

const call = (
  promptTokens: number | undefined,
  outputTokens = 0,
  fields: StepInit = {},
) =>
  create(StepSchema, {
    kind: Step_Kind.LLM_CALL,
    status: Step_Status.DONE,
    agentName: MAIN_AGENT_NAME,
    metrics: { promptTokens, outputTokens },
    ...fields,
  });
const reply = (...steps: ReturnType<typeof call>[]) =>
  create(MessageSchema, { role: Message_Role.ASSISTANT, steps });
const hosted = (contextLimit?: number) => ({
  provider: ModelProvider.OPENROUTER,
  contextLimit,
});
const ollama = (contextLimit: number) => ({
  provider: ModelProvider.OLLAMA,
  contextLimit,
});

test("appears at exactly half and turns near-full at 85%", () => {
  const at = (input: number, output = 0) =>
    contextUsage([reply(call(input, output))], [], hosted(1000));
  expect(at(499)).toBeNull();
  expect(at(499, 1)).toEqual({ used: 500, limit: 1000, nearLimit: false });
  expect(at(849)?.nearLimit).toBe(false);
  expect(at(850)?.nearLimit).toBe(true);
  expect(at(1200)).toEqual({ used: 1200, limit: 1000, nearLimit: true });
});

test("needs a known limit and a measured call", () => {
  const history = [reply(call(900))];
  expect(contextUsage(history, [], undefined)).toBeNull();
  expect(contextUsage(history, [], hosted())).toBeNull();
  expect(contextUsage([], [], hosted(1000))).toBeNull();
  expect(contextUsage([reply(call(undefined))], [], hosted(1000))).toBeNull();
});

test("measures the main agent's latest finished call without summing", () => {
  const history = [reply(call(500, 50), call(600, 20))];
  expect(contextUsage(history, [], hosted(1000))?.used).toBe(620);
  const live = [
    call(700, 10),
    call(990, 0, { agentName: SUBAGENT_NAME }),
    call(990, 0, { kind: Step_Kind.TOOL_CALL, toolName: "generate_image" }),
    call(990, 0, { status: Step_Status.ERROR }),
    call(undefined, 0, { status: Step_Status.RUNNING }),
  ];
  expect(contextUsage(history, live, hosted(1000))?.used).toBe(710);
});

test("cached tokens are already part of the input", () => {
  const cached = call(0, 0, {
    metrics: { promptTokens: 600, cachedTokens: 590, outputTokens: 10 },
  });
  expect(contextUsage([reply(cached)], [], hosted(1000))?.used).toBe(610);
});

test("follows the selected model's limit", () => {
  const history = [reply(call(600))];
  expect(contextUsage(history, [], hosted(1000))?.limit).toBe(1000);
  expect(contextUsage(history, [], hosted(2000))).toBeNull();
});

test("follows what is left after history is cut, not replaced replies", () => {
  const first = reply(call(550));
  const regenerated = create(MessageSchema, {
    role: Message_Role.ASSISTANT,
    versions: [{ steps: [call(950)] }],
  });
  expect(contextUsage([first, regenerated], [], hosted(1000))?.used).toBe(550);
});

test("still shows an Ollama chat as full once Ollama drops old messages", () => {
  const history = [reply(call(900, 50)), reply(call(300, 10))];
  expect(contextUsage(history, [], ollama(1000))).toEqual({
    used: 900,
    limit: 1000,
    nearLimit: true,
  });
  // Hosted prompts shrink only when reasoning from finished turns is left out.
  expect(contextUsage(history, [], hosted(1000))).toBeNull();
  expect(contextUsage(history.slice(1), [], ollama(1000))).toBeNull();
});
