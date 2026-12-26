import { useMemo } from "react";
import { contextUsage } from "../../lib/contextUsage";

/**
 * React Compiler assumes a plain call may change its arguments and stops
 * memoizing around it; a hook's arguments count as immutable.
 */
export function useContextUsage(
  ...[messages, liveSteps, model]: Parameters<typeof contextUsage>
) {
  return useMemo(
    () => contextUsage(messages, liveSteps, model),
    [messages, liveSteps, model],
  );
}
