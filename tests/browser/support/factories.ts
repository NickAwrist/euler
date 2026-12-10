import type { DescMessage, MessageInitShape } from "@bufbuild/protobuf";
import { timestampFromMs } from "@bufbuild/protobuf/wkt";
import type { GetRuntimeResponseSchema } from "../../../src/gen/euler/v1/agent_pb";
import type { EventSchema } from "../../../src/gen/euler/v1/events_pb";
import {
  FeatureId,
  type FeatureSchema,
} from "../../../src/gen/euler/v1/features_pb";
import type { McpServerSchema } from "../../../src/gen/euler/v1/mcp_pb";
import {
  InputCapability,
  ModelProvider,
  type ModelSchema,
} from "../../../src/gen/euler/v1/models_pb";
import {
  type MessageSchema,
  Message_Role,
  type SessionSchema,
  type SessionSummarySchema,
} from "../../../src/gen/euler/v1/sessions_pb";
import type { SkillSchema } from "../../../src/gen/euler/v1/skills_pb";

/** Deterministic reference epoch (2026-01-01T00:00:00Z). */
export const T0 = Date.UTC(2026, 0, 1);

export type Init<S extends DescMessage> = Exclude<
  MessageInitShape<S>,
  { $typeName: string }
>;

export type SummaryInit = Init<typeof SessionSummarySchema>;
export type SessionInit = Init<typeof SessionSchema>;
export type MessageInit = Init<typeof MessageSchema>;
export type ModelInit = Init<typeof ModelSchema>;
export type RuntimeInit = Init<typeof GetRuntimeResponseSchema>;
export type FeatureInit = Init<typeof FeatureSchema>;
export type EventInit = Init<typeof EventSchema>;
export type SkillInit = Init<typeof SkillSchema>;
export type McpServerInit = Init<typeof McpServerSchema>;

export const at = timestampFromMs;

export const sandbox = { kind: { case: "sandbox" as const, value: {} } };

const workspaceCommands = [
  {
    name: "directory",
    description: "Allow this chat to work in a folder on the server",
  },
  { name: "link", description: "Work in another chat's workspace" },
  { name: "sandbox", description: "Return this chat to its private workspace" },
];

/** Default chat features matching a healthy server. */
export function defaultFeatures(): FeatureInit[] {
  return [
    {
      id: FeatureId.FILES,
      label: "Files",
      sidebarTab: "Files",
      commands: [
        ...workspaceCommands,
        {
          name: "workspace",
          description: "Show files in this chat's workspace",
        },
      ],
    },
    {
      id: FeatureId.SANDBOX,
      label: "Sandbox",
      sidebarTab: "Jobs",
      commands: workspaceCommands,
    },
    { id: FeatureId.SKILLS, label: "Skills" },
    { id: FeatureId.SUBAGENTS, label: "Subagents", sidebarTab: "Agents" },
  ].map((feature) => ({ ...feature, toggleable: true, enabled: true }));
}

export const chatFeatures: FeatureInit[] = defaultFeatures();

export function message(
  role: "user" | "assistant" | "event",
  content: string,
  fields: Pick<
    MessageInitShape<typeof MessageSchema>,
    "attachments" | "steps"
  > = {},
): MessageInit {
  const roles = {
    user: Message_Role.USER,
    assistant: Message_Role.ASSISTANT,
    event: Message_Role.EVENT,
  };
  return { ...fields, role: roles[role], content };
}

export function ollamaModel(id: string, fields: ModelInit = {}): ModelInit {
  return {
    id,
    name: id,
    lab: "Ollama",
    provider: ModelProvider.OLLAMA,
    configured: true,
    inputCapabilities: [InputCapability.TEXT],
    ...fields,
  };
}

export function openRouterModel(
  route: string,
  fields: ModelInit = {},
): ModelInit {
  return {
    id: `openrouter:${route}`,
    route,
    name: route.split("/").at(-1),
    lab: route.split("/")[0],
    publisherId: route.split("/")[0],
    provider: ModelProvider.OPENROUTER,
    configured: true,
    inputCapabilities: [InputCapability.TEXT],
    ...fields,
  };
}

export function sessionSummary(
  id: string,
  fields: Partial<SummaryInit> = {},
): SummaryInit {
  return {
    id,
    customTitle: id,
    updatedAt: at(T0),
    ...fields,
  };
}

export function chatSession(
  id: string,
  fields: Partial<SessionInit> = {},
): SessionInit {
  return {
    id,
    customTitle: id,
    workspace: sandbox,
    history: [],
    createdAt: at(T0),
    updatedAt: at(T0),
    ...fields,
  };
}
