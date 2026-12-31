import { createClient } from "@connectrpc/connect";
import { createConnectTransport } from "@connectrpc/connect-web";
import type { RunContext, Step } from "../../RunContext";
import { envConfig } from "../../env";
import { resolveModelSelection } from "../../llm";
import { ollamaContextTokens } from "../../llm/ollamaProvider";
import { type GpuHold, GpuReservations } from "../../texel/GpuReservations";
import { ReservationService } from "../../texel/gen/texel/v1/reservation_pb";
import { gpuWaitLabel } from "../../texel/waitLabel";

/** Absent unless Texel is configured. */
export const gpuReservations = envConfig.texelUrl
  ? new GpuReservations(
      createClient(
        ReservationService,
        createConnectTransport({ baseUrl: envConfig.texelUrl }),
      ),
    )
  : undefined;

/**
 * Holds the GPU for a local model, and nothing for a hosted one. A wait shows
 * up in the chat as a step.
 */
export async function waitForGpu(
  hold: GpuHold,
  selection: string,
  signal: AbortSignal,
  ctx: RunContext,
  turnIndex: number,
): Promise<void> {
  const { provider, model } = resolveModelSelection(selection);
  if (provider !== "ollama") {
    hold.release();
    return;
  }
  let step: Step | undefined;
  await hold.use(model, ollamaContextTokens(), signal, ({ blockedBy }) => {
    const label = gpuWaitLabel(blockedBy);
    if (step) ctx.relabelStep(step, label);
    else
      step = ctx.beginStep({
        kind: "tool_call",
        turnIndex,
        toolName: "wait_for_gpu",
        label,
      });
  });
  if (step) ctx.endStep(step, signal.aborted ? "Stopped waiting" : "Ready");
}
