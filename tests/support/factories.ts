import { createSessionRow } from "../../src/db";
import type { ToolPermissionRule } from "../../src/schemas/toolPermissions";
import {
  type UserPreferences,
  type UserPreferencesPatch,
  userPreferencesSchema,
} from "../../src/schemas/userPreferences";
import { SCRIPTED_MODEL_ID, type ToolCall } from "./model";

export const T0 = Date.UTC(2026, 0, 1);

export function seedSession(
  owner: string,
  options?: Partial<{
    id: string;
    model: string;
    createdAt: number;
    ephemeral: boolean;
    expiresAt: number | null;
  }>,
): string {
  const id = options?.id ?? crypto.randomUUID();
  createSessionRow(
    owner,
    id,
    options?.createdAt ?? T0,
    options?.model ?? SCRIPTED_MODEL_ID,
    options?.ephemeral
      ? (options.expiresAt ?? T0 + 24 * 60 * 60 * 1000)
      : (options?.expiresAt ?? null),
  );
  return id;
}

export function permissionRule(
  overrides?: Partial<ToolPermissionRule>,
): ToolPermissionRule {
  return {
    id: overrides?.id ?? crypto.randomUUID(),
    tool: overrides?.tool ?? "*",
    action: overrides?.action ?? "ask",
    condition: overrides?.condition ?? { kind: "any" },
    ...(overrides?.sessionId ? { sessionId: overrides.sessionId } : {}),
  };
}

export function allToolsRule(
  action: ToolPermissionRule["action"] = "ask",
): ToolPermissionRule {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    tool: "*",
    action,
    condition: { kind: "any" },
  };
}

export function preferences(patch?: UserPreferencesPatch): UserPreferences {
  const base = userPreferencesSchema.parse({});
  if (!patch) return base;
  return userPreferencesSchema.parse({
    settings: { ...base.settings, ...patch.settings },
    appearance: { ...base.appearance, ...patch.appearance },
    layout: { ...base.layout, ...patch.layout },
    toolPermissions: patch.toolPermissions ?? base.toolPermissions,
  });
}

export function bashCall(
  command: string,
  options?: { background?: boolean; outputFiles?: string[]; id?: string },
): ToolCall {
  return {
    id: options?.id,
    name: "bash",
    args: {
      command,
      ...(options?.background !== undefined
        ? { background: options.background }
        : {}),
      ...(options?.outputFiles ? { outputFiles: options.outputFiles } : {}),
    },
  };
}
