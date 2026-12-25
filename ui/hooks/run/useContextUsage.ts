import { contextUsage } from "../../lib/contextUsage";

/**
 * React Compiler assumes a plain call may change its arguments and stops
 * memoizing around it; a hook's arguments count as immutable.
 */
export function useContextUsage(...args: Parameters<typeof contextUsage>) {
  return contextUsage(...args);
}
