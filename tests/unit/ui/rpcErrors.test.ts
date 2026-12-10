import { expect, test } from "bun:test";
import { Code } from "@connectrpc/connect";
import { ApiError } from "../../../ui/lib/apiError";
import { withErrorMessage } from "../../../ui/lib/rpc";

test("withErrorMessage applies fallback text only to unexplained RPC failures and preserves cancellations", async () => {
  const unexplained = await withErrorMessage(
    Promise.reject(new ApiError("HTTP 503", undefined, Code.Unavailable)),
    "Failed to load tools",
  ).catch((caught: unknown) => caught);
  expect(unexplained).toBeInstanceOf(ApiError);
  expect((unexplained as ApiError).message).toBe("Failed to load tools");
  expect((unexplained as ApiError).code).toBe(Code.Unavailable);

  const explained = new ApiError("Skill name is taken", {
    code: "CONFLICT",
    message: "Skill name is taken",
  });
  expect(
    await withErrorMessage(
      Promise.reject(explained),
      "Failed to create skill",
    ).catch((caught: unknown) => caught),
  ).toBe(explained);

  const aborted = new DOMException("Aborted", "AbortError");
  expect(
    await withErrorMessage(Promise.reject(aborted), "Failed").catch(
      (caught: unknown) => caught,
    ),
  ).toBe(aborted);
});
