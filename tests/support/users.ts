import { type Api, rpc } from "./rpc";

let uniqueCounter = 0;

/** Fresh per-test user identity and bound in-process RPC client. */
export function newUser(): { id: string; api: Api } {
  const id = crypto.randomUUID();
  return { id, api: rpc(id) };
}

/** Monotonic unique token for isolating process-wide memoization caches. */
export function unique(prefix = "id"): string {
  uniqueCounter += 1;
  return `${prefix}-${uniqueCounter}`;
}
