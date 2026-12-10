import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { agentRuntime } from "../../src/agents/runtime/AgentRuntime";
import {
  createSkillRow,
  deleteSkillRow,
  ensureUserData,
  listSkills,
  setBraveSearchApiKey,
  setVercelGatewayApiKey,
} from "../../src/db";
import type {
  Feature,
  FeatureId,
  FeatureRun,
} from "../../src/features/Feature";
import {
  FEATURES,
  activeFeatures,
  featureIds,
  openFeatureTools,
} from "../../src/features/index";
import { FeatureId as WireFeatureId } from "../../src/gen/euler/v1/features_pb";
import { workspaceService } from "../../src/workspaces/WorkspaceService";
import { useScriptedModel } from "../support/model";
import { Code, rpcCode } from "../support/rpc";
import { useFakeSandbox } from "../support/sandbox";
import { until } from "../support/until";
import { newUser } from "../support/users";

const feature = (id: FeatureId): Feature =>
  FEATURES.find((candidate) => candidate.id === id)!;

function run(
  ownerUuid: string,
  agentKind: FeatureRun["agentKind"],
  features: readonly Feature[] = FEATURES,
): FeatureRun {
  return {
    ownerUuid,
    agentKind,
    active: featureIds(features),
    signal: new AbortController().signal,
    host: agentRuntime.catalogHost(ownerUuid, agentKind),
  };
}

const activeIds = async (ownerUuid: string) =>
  featureIds(await activeFeatures(ownerUuid));

test("a feature is active only while its requirements are met and it is enabled", async () => {
  const user = newUser();
  const other = newUser();
  ensureUserData(user.id);

  const sandbox = useFakeSandbox({
    capability: { capable: false, reason: "bubblewrap is not installed" },
  });
  const unmet = await activeIds(user.id);
  for (const id of ["sandbox", "web", "imageGeneration", "mcp"] as const)
    expect(unmet.has(id)).toBe(false);
  expect(unmet.has("subagents")).toBe(true);
  expect(unmet.has("skills")).toBe(true);
  expect(await feature("sandbox").capable()).toEqual({
    capable: false,
    reason: "bubblewrap is not installed",
  });

  sandbox.capability = { capable: true };
  setBraveSearchApiKey("brave-key");
  setVercelGatewayApiKey("vck-key");
  const met = await activeIds(user.id);
  for (const id of ["sandbox", "web", "imageGeneration"] as const)
    expect(met.has(id)).toBe(true);

  await user.api.features.setFeatureEnabled({
    id: WireFeatureId.WEB,
    enabled: false,
  });
  expect((await activeIds(user.id)).has("web")).toBe(false);
  expect((await activeIds(other.id)).has("web")).toBe(true);

  await user.api.features.setFeatureEnabled({
    id: WireFeatureId.IMAGE_GENERATION,
    enabled: false,
  });
  expect((await activeIds(user.id)).has("imageGeneration")).toBe(false);
  expect((await activeIds(other.id)).has("imageGeneration")).toBe(true);
});

test("features report why they cannot run and only switchable ones can be set", async () => {
  const user = newUser();
  useFakeSandbox({ capability: { capable: true } });
  const listed = (await user.api.features.listFeatures({})).features;

  expect(listed.find(({ id }) => id === WireFeatureId.WEB)).toMatchObject({
    toggleable: true,
    enabled: true,
    unavailableReason: "Needs a Brave Search API key",
  });
  expect(
    listed.find(({ id }) => id === WireFeatureId.IMAGE_GENERATION),
  ).toMatchObject({
    toggleable: true,
    enabled: true,
    unavailableReason: "Needs an OpenRouter or Vercel AI Gateway API key",
  });
  expect(
    listed.find(({ id }) => id === WireFeatureId.SANDBOX)?.unavailableReason,
  ).toBeUndefined();
  expect(listed.find(({ id }) => id === WireFeatureId.MCP)?.toggleable).toBe(
    false,
  );
  expect(
    await rpcCode(
      user.api.features.setFeatureEnabled({
        id: WireFeatureId.MCP,
        enabled: false,
      }),
    ),
  ).toBe(Code.InvalidArgument);
});

test("each kind of agent gets its own tools, all named by the feature that adds them", async () => {
  const user = newUser();
  ensureUserData(user.id);
  const names = async (kind: FeatureRun["agentKind"]) =>
    (await openFeatureTools(FEATURES, run(user.id, kind))).tools.map(
      (tool) => tool.name,
    );
  const main = await names("main");
  for (const tool of [
    "read_file",
    "bash",
    "get_job",
    "web_search",
    "generate_image",
    "load_skill",
    "manage_skills",
    "send_message",
    "spawn_agent",
  ])
    expect(main).toContain(tool);
  expect(main).not.toContain("ask_parent");
  const general = await names("general");
  expect(general).toContain("ask_parent");
  for (const tool of ["spawn_agent", "cancel_agent", "manage_skills"])
    expect(general).not.toContain(tool);

  // A tool missing from toolNames would keep working after its feature is switched off.
  for (const kind of ["main", "general"] as const)
    for (const candidate of FEATURES) {
      const { tools } = await candidate.tools(run(user.id, kind));
      for (const tool of tools)
        expect(candidate.toolNames).toContain(tool.name);
    }
});

test("skills reach only their owner's agents", async () => {
  const user = newUser();
  const other = newUser();
  ensureUserData(user.id);
  const skills = feature("skills");
  const mine = createSkillRow(user.id, {
    name: "feature-release-notes",
    description: "Write release notes.",
    instructions: "Release instructions only.",
    user_invocable: true,
    disable_model_invocation: false,
  });
  const theirs = createSkillRow(other.id, {
    name: "feature-private-skill",
    description: "Private metadata.",
    instructions: "Private instructions.",
    user_invocable: true,
    disable_model_invocation: false,
  });
  const scope = run(user.id, "main");
  const prompt = skills.prompt(scope, "Use $feature-release-notes.");
  expect(prompt).toContain(mine.instructions);
  expect(prompt).not.toContain(theirs.description);
  const load = (await skills.tools(scope)).tools.find(
    (tool) => tool.name === "load_skill",
  )!;
  expect((await load.execute({ name: theirs.name })).text).toBe(
    `Error: skill '${theirs.name}' not found`,
  );
});

test("skills stay on with none saved, so the agent can write the first", async () => {
  const user = newUser();
  ensureUserData(user.id);
  for (const skill of listSkills(user.id)) deleteSkillRow(user.id, skill.id);
  expect((await activeIds(user.id)).has("skills")).toBe(true);
  const skills = feature("skills");
  const scope = run(user.id, "main");
  expect((await skills.tools(scope)).tools.map((tool) => tool.name)).toEqual([
    "manage_skills",
  ]);
  expect(skills.prompt(scope, "Hello")).toBe("");

  await user.api.features.setFeatureEnabled({
    id: WireFeatureId.SKILLS,
    enabled: false,
  });
  expect((await activeIds(user.id)).has("skills")).toBe(false);
});

test("a chat runs with only a model provider", async () => {
  const user = newUser();
  useFakeSandbox({
    capability: { capable: false, reason: "bubblewrap is not installed" },
  });
  const model = useScriptedModel();
  model.reply({ text: "Hi there" });

  await user.api.features.setFeatureEnabled({
    id: WireFeatureId.FILES,
    enabled: false,
  });
  const { id } = await user.api.sessions.createSession({});
  await user.api.agent.sendMessage({
    sessionId: id,
    content: "Hello",
    settings: {
      metadata: { systemPrompt: "Be brief.\n{{SESSION_DIRECTORY}}" },
      model: model.id,
    },
  });

  const state = await until("activation completes", () => {
    const snapshot = agentRuntime.snapshot(user.id, id);
    return !snapshot.activation && snapshot.queued.length === 0
      ? snapshot
      : false;
  });
  expect(state.agents[0]?.status).toBe("idle");

  const request = model.requests[0]!.body;
  expect(String(request.messages[0]?.content)).not.toContain(
    "Session directory",
  );
  const tools = (request.tools ?? []).map((tool) => tool.function?.name);
  for (const tool of ["read_file", "bash", "web_search"])
    expect(tools).not.toContain(tool);
  expect(tools).toContain("spawn_agent");
  // No workspace feature is active, so the chat never gets a directory.
  expect(existsSync(workspaceService.retainedPath(user.id, id))).toBe(false);
});
