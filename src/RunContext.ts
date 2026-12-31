import type { BaseAgent } from "./agents/BaseAgent";
import type { ToolOutputAttachment } from "./attachments/types";
import type { RunPermissions } from "./permissions/PermissionService";
import type { DisplayIcon } from "./schemas/icons";
import type { Workspace } from "./workspaces/WorkspaceService";

export type StepStatus = "running" | "done" | "error";

export type LlmMetrics = {
  cost?: number;
  cachedTokens?: number;
  outputTokens?: number;
  outputDurationMs?: number;
  promptTokens?: number;
  promptDurationMs?: number;
  totalDurationMs?: number;
  loadDurationMs?: number;
  tokensPerSecond?: number;
  /** Time from the model request to its last reasoning token. */
  thinkingDurationMs?: number;
  /** Billed cost split by token class. */
  costBreakdown?: CostBreakdown;
  /** What the cached input would have cost at the uncached input price. */
  cacheSavings?: number;
};

export type CostBreakdown = {
  cachedInput: number;
  uncachedInput: number;
  output: number;
};

export type Step = {
  kind: "llm_call" | "tool_call" | "complete" | "error";
  status: StepStatus;
  turnIndex: number;
  toolName?: string;
  /** Shown in place of the tool's name. */
  label?: string;
  toolIcons?: readonly DisplayIcon[];
  jobId?: string;
  args?: Record<string, unknown>;
  result?: string;
  thinking?: string;
  metrics?: LlmMetrics;
  error?: string;
  startedAt: string;
  endedAt?: string;
};

export type OnStepChange = (ctx: RunContext, step: Step) => void;
export type OnStreamDelta = (
  contentDelta: string,
  thinkingDelta: string,
  agentName: string,
) => void;

export class RunContext {
  /** Checks a call against the user's live rules and approvals. A run without it can call no tool. */
  authorizeToolCall?: (
    tool: string,
    args: Record<string, unknown>,
    icons?: readonly DisplayIcon[],
  ) => Promise<void>;
  jobs?: import("./tools/background").JobExecutor;
  readonly agentName: string;
  readonly signal?: AbortSignal;
  readonly ownerUuid: string;
  readonly sessionId: string;
  readonly workspace?: Workspace;
  readonly permissions: RunPermissions;
  private _steps: Step[] = [];
  /** Files explicitly written by tools in this activation. */
  readonly writtenFiles = new Set<string>();
  /** Tool outputs attached to this activation’s reply. */
  private _outputAttachments: ToolOutputAttachment[] = [];
  private _onChange?: OnStepChange;
  private _onStreamDelta?: OnStreamDelta;

  constructor(
    agentInstance: BaseAgent,
    permissions: RunPermissions,
    onChange?: OnStepChange,
    onStreamDelta?: OnStreamDelta,
    signal?: AbortSignal,
    ownerUuid = "",
    workspace?: Workspace,
    sessionId = "",
  ) {
    this.agentName = agentInstance.name;
    this._onChange = onChange;
    this._onStreamDelta = onStreamDelta;
    this.signal = signal;
    this.ownerUuid = ownerUuid;
    this.sessionId = sessionId;
    this.workspace = workspace;
    this.permissions = permissions;
  }

  /** Emit a streaming token delta for content and/or thinking. */
  streamDelta(contentDelta: string, thinkingDelta: string): void {
    this._onStreamDelta?.(contentDelta, thinkingDelta, this.agentName);
  }

  /** Begin a new step. Fires onChange. */
  beginStep(init: {
    kind: Step["kind"];
    turnIndex: number;
    toolName?: string;
    label?: string;
    toolIcons?: readonly DisplayIcon[];
    args?: Record<string, unknown>;
  }): Step {
    const step: Step = {
      kind: init.kind,
      status: "running",
      turnIndex: init.turnIndex,
      toolName: init.toolName,
      label: init.label,
      ...(init.toolIcons?.length ? { toolIcons: init.toolIcons } : {}),
      args: init.args,
      startedAt: new Date().toISOString(),
    };
    this._steps.push(step);
    this._onChange?.(this, step);
    return step;
  }

  /** Change what a running step shows. Fires onChange if it differs. */
  relabelStep(step: Step, label: string): void {
    if (step.status !== "running" || step.label === label) return;
    step.label = label;
    this._onChange?.(this, step);
  }

  /** End the given running step with a result. Fires onChange. */
  endStep(
    step: Step,
    result: string,
    thinking?: string,
    metrics?: LlmMetrics,
  ): void {
    if (step.status !== "running" || !this._steps.includes(step)) return;
    step.status = "done";
    step.result = result;
    if (thinking) step.thinking = thinking;
    if (metrics) step.metrics = metrics;
    step.endedAt = new Date().toISOString();
    this._onChange?.(this, step);
  }

  /** Mark the given step as failed. Fires onChange. */
  failStep(step: Step, error: string): void {
    if (step.status !== "running" || !this._steps.includes(step)) return;
    step.status = "error";
    step.error = error;
    step.endedAt = new Date().toISOString();
    this._onChange?.(this, step);
  }

  /**
   * Error recovery when the caller did not keep a step handle (e.g. thrown from `run`).
   * Prefer explicit `failStep(step, ...)` in new code.
   */
  failLastRunningStep(error: string): void {
    for (let i = this._steps.length - 1; i >= 0; i--) {
      const s = this._steps[i];
      if (s?.status === "running") {
        this.failStep(s, error);
        return;
      }
    }
  }

  /** Record tool outputs for the reply, skipping duplicates already recorded. */
  addOutputAttachments(attachments: readonly ToolOutputAttachment[]): void {
    const key = (attachment: ToolOutputAttachment) =>
      attachment.kind === "image"
        ? `image:${attachment.id}`
        : `web:${attachment.url}`;
    for (const attachment of attachments) {
      const nextKey = key(attachment);
      if (!this._outputAttachments.some((a) => key(a) === nextKey)) {
        this._outputAttachments.push(attachment);
      }
    }
  }

  get outputAttachments(): readonly ToolOutputAttachment[] {
    return this._outputAttachments;
  }

  /** The currently active step (last step with status "running"), or null. */
  get currentStep(): Step | null {
    for (let i = this._steps.length - 1; i >= 0; i--) {
      const s = this._steps[i];
      if (s && s.status === "running") return s;
    }
    return null;
  }

  /** All steps (completed + current). */
  get steps(): readonly Step[] {
    return this._steps;
  }

  wireStep(step: Step): Record<string, unknown> {
    const out: Record<string, unknown> = {
      kind: step.kind,
      status: step.status,
      turnIndex: step.turnIndex,
      startedAt: step.startedAt,
    };
    if (step.endedAt) out.endedAt = step.endedAt;
    if (step.toolName) out.toolName = step.toolName;
    if (step.label) out.label = step.label;
    if (step.toolIcons?.length) out.toolIcons = step.toolIcons;
    if (step.jobId) out.jobId = step.jobId;
    if (step.args) out.args = step.args;
    if (step.result !== undefined) out.result = step.result;
    if (step.thinking !== undefined) out.thinking = step.thinking;
    if (step.metrics !== undefined) out.metrics = step.metrics;
    if (step.error !== undefined) out.error = step.error;
    out.agentName = this.agentName;
    return out;
  }
}
