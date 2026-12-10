import {
  type DescMessage,
  type DescMethod,
  type DescService,
  type MessageInitShape,
  type MessageShape,
  create,
  fromJson,
  toBinary,
  toJson,
} from "@bufbuild/protobuf";
import type { Request } from "@playwright/test";
import { AgentService } from "../../../src/gen/euler/v1/agent_pb";
import { AttachmentService } from "../../../src/gen/euler/v1/attachments_pb";
import {
  ErrorCode,
  ErrorDetailSchema,
} from "../../../src/gen/euler/v1/common_pb";
import { DebugService } from "../../../src/gen/euler/v1/debug_pb";
import { DirectoryService } from "../../../src/gen/euler/v1/directories_pb";
import { EventService } from "../../../src/gen/euler/v1/events_pb";
import { FeatureService } from "../../../src/gen/euler/v1/features_pb";
import { JobService } from "../../../src/gen/euler/v1/jobs_pb";
import { McpServerService } from "../../../src/gen/euler/v1/mcp_pb";
import { ModelService } from "../../../src/gen/euler/v1/models_pb";
import { PreferenceService } from "../../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../../src/gen/euler/v1/sessions_pb";
import { SkillService } from "../../../src/gen/euler/v1/skills_pb";
import { UsageService } from "../../../src/gen/euler/v1/usage_pb";
import { WorkspaceService } from "../../../src/gen/euler/v1/workspace_pb";

const SERVICES = [
  AgentService,
  AttachmentService,
  DebugService,
  DirectoryService,
  EventService,
  FeatureService,
  JobService,
  McpServerService,
  ModelService,
  PreferenceService,
  ProviderService,
  SessionService,
  SkillService,
  UsageService,
  WorkspaceService,
] as const;

export class RpcFailure {
  constructor(
    readonly code: string,
    readonly message: string,
    readonly errorCode?: keyof typeof ErrorCode,
  ) {}
}

export const HTTP_STATUS: Record<string, number> = {
  invalid_argument: 400,
  not_found: 404,
  permission_denied: 403,
  failed_precondition: 400,
  resource_exhausted: 429,
  unavailable: 503,
  unimplemented: 501,
  internal: 500,
};

export type RpcContext = {
  userId: string | undefined;
  request: Request;
};

export type AnyMethod<
  I extends DescMessage = DescMessage,
  O extends DescMessage = DescMessage,
> = {
  readonly input: I;
  readonly output: O;
  readonly name: string;
  readonly parent: DescService;
  readonly methodKind: string;
};

export type UnaryMethod<
  I extends DescMessage = DescMessage,
  O extends DescMessage = DescMessage,
> = AnyMethod<I, O> & { readonly methodKind: "unary" };

export type ServerStreamingMethod<
  I extends DescMessage = DescMessage,
  O extends DescMessage = DescMessage,
> = AnyMethod<I, O> & { readonly methodKind: "server_streaming" };

export type UnaryHandler<I extends DescMessage, O extends DescMessage> = (
  request: MessageShape<I>,
  context: RpcContext,
) =>
  | MessageInitShape<O>
  | RpcFailure
  | Promise<MessageInitShape<O> | RpcFailure>;

export type StreamHandler<I extends DescMessage, O extends DescMessage> = (
  request: MessageShape<I>,
  context: RpcContext,
) =>
  | MessageInitShape<O>[]
  | RpcFailure
  | Promise<MessageInitShape<O>[] | RpcFailure>;

export type MethodEntry = {
  key: string;
  fullKey: string;
  method: DescMethod;
};

const METHODS_BY_PATH = new Map<string, MethodEntry>(
  SERVICES.flatMap((service) =>
    service.methods.map((method) => [
      `/api/rpc/${service.typeName}/${method.name}`,
      {
        key: `${service.typeName.replace("euler.v1.", "")}/${method.name}`,
        fullKey: `${service.typeName}/${method.name}`,
        method,
      },
    ]),
  ),
);

export function methodEntry(pathname: string): MethodEntry | undefined {
  return METHODS_BY_PATH.get(pathname);
}

export function methodFullKey(method: {
  parent: DescService;
  name: string;
}): string {
  return `${method.parent.typeName}/${method.name}`;
}

/** Wraps one JSON message as a Connect stream envelope frame. */
export function connectFrame(json: unknown, flags = 0): Buffer {
  const body = Buffer.from(JSON.stringify(json));
  const header = Buffer.alloc(5);
  header.writeUInt8(flags, 0);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

export function encodeStreamResponse(
  output: DescMessage,
  messages: unknown[],
): Buffer {
  const frames = messages.map((message) =>
    connectFrame(toJson(output, create(output, message as never))),
  );
  return Buffer.concat([...frames, connectFrame({}, 2)]);
}

export function encodeUnaryResponse(
  output: DescMessage,
  message: unknown,
): unknown {
  return toJson(output, create(output, message as never));
}

export function failureJson(failure: RpcFailure) {
  const errorCode = failure.errorCode;
  return {
    code: failure.code,
    message: failure.message,
    ...(errorCode
      ? {
          details: [
            {
              type: "euler.v1.ErrorDetail",
              value: Buffer.from(
                toBinary(
                  ErrorDetailSchema,
                  create(ErrorDetailSchema, {
                    code: ErrorCode[errorCode],
                    message: failure.message,
                  }),
                ),
              )
                .toString("base64")
                .replace(/=+$/, ""),
            },
          ],
        }
      : {}),
  };
}

export function decodeRequest(method: DescMethod, request: Request): unknown {
  const raw = request.postDataBuffer();
  if (
    method.methodKind === "server_streaming" &&
    raw &&
    raw.length >= 5 &&
    (request.headers()["content-type"] ?? "").includes("connect+json")
  ) {
    const length = raw.readUInt32BE(1);
    const body = raw.subarray(5, 5 + length).toString("utf8");
    return fromJson(method.input, body ? JSON.parse(body) : {});
  }
  return fromJson(method.input, request.postDataJSON() ?? {});
}
