import type { MessageInitShape } from "@bufbuild/protobuf";
import type { PreviewPromptRequestSchema } from "../../src/gen/euler/v1/debug_pb";
import { debugClient } from "../lib/rpc";

export async function previewPrompt(
  request: MessageInitShape<typeof PreviewPromptRequestSchema>,
) {
  return debugClient.previewPrompt(request);
}
