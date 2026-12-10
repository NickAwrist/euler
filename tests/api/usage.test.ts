import { expect, test } from "bun:test";
import { recordUsage } from "../../src/db/usage";
import { UsageGrouping } from "../../src/gen/euler/v1/usage_pb";
import { Code, rpc, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

test("usage API returns user-scoped aggregates, filters providers, and rejects invalid queries", async () => {
  const user = newUser();
  const other = newUser();
  recordUsage(user.id, "openrouter:anthropic/sonnet", {
    promptTokens: 100,
    outputTokens: 20,
  });
  recordUsage(user.id, "openrouter:openai/gpt", { promptTokens: 200 });
  recordUsage(other.id, "local", { promptTokens: 900 });

  const all = await user.api.usage.getUsage({
    days: 7,
    grouping: UsageGrouping.HOUR,
  });
  expect(all.totals).toMatchObject({ calls: 2, tokens: 320 });
  expect(all.breakdown?.rows).toHaveLength(1);
  expect(all.chart?.series.length).toBeGreaterThanOrEqual(1);

  const filtered = await user.api.usage.getUsage({
    days: 7,
    providers: ["anthropic"],
  });
  expect(filtered.totals).toMatchObject({ calls: 1, tokens: 120 });

  for (const request of [
    { days: 365 },
    { grouping: 9 as UsageGrouping },
    { sorting: [{ column: 0 }] },
    {
      sorting: [
        { column: 2, descending: true },
        { column: 2, descending: false },
      ],
    },
  ]) {
    expect(await rpcCode(user.api.usage.getUsage(request))).toBe(
      Code.InvalidArgument,
    );
  }
  expect(await rpcCode(rpc(null).usage.getUsage({ days: 7 }))).toBe(
    Code.InvalidArgument,
  );
});
