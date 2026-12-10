import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  GetUsageRequestSchema,
  GetUsageResponse,
} from "../../src/gen/euler/v1/usage_pb";
import { usageClient } from "../lib/rpc";

export async function fetchUsage(
  request: MessageInitShape<typeof GetUsageRequestSchema>,
  signal?: AbortSignal,
): Promise<GetUsageResponse> {
  return usageClient.getUsage(request, { signal });
}
