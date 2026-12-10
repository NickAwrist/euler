import {
  type DescMessage,
  type MessageInitShape,
  type MessageShape,
  create,
} from "@bufbuild/protobuf";
import type { Page, Route } from "@playwright/test";
import { AgentService } from "../../../src/gen/euler/v1/agent_pb";
import type { ErrorCode } from "../../../src/gen/euler/v1/common_pb";
import {
  EventService,
  SubscribeResponseSchema,
} from "../../../src/gen/euler/v1/events_pb";
import { FeatureService } from "../../../src/gen/euler/v1/features_pb";
import { ModelService } from "../../../src/gen/euler/v1/models_pb";
import {
  PreferenceService,
  UpdatePreferencesRequestSchema,
} from "../../../src/gen/euler/v1/preferences_pb";
import { ProviderService } from "../../../src/gen/euler/v1/providers_pb";
import { SessionService } from "../../../src/gen/euler/v1/sessions_pb";
import { SkillService } from "../../../src/gen/euler/v1/skills_pb";
import { WorkspaceService } from "../../../src/gen/euler/v1/workspace_pb";
import { fromProtoRule } from "../../../src/permissions/wire";
import {
  preferencesPatch,
  preferences as toProto,
} from "../../../src/preferences/wire";
import {
  type UserPreferences,
  type UserPreferencesPatch,
  userPreferencesSchema,
} from "../../../src/schemas/userPreferences";
import {
  type EventInit,
  type FeatureInit,
  type ModelInit,
  type RuntimeInit,
  type SessionInit,
  type SkillInit,
  type SummaryInit,
  defaultFeatures,
  ollamaModel,
  sandbox,
} from "./factories";
import {
  type AnyMethod,
  HTTP_STATUS,
  RpcFailure,
  type ServerStreamingMethod,
  type StreamHandler,
  type UnaryHandler,
  type UnaryMethod,
  decodeRequest,
  encodeStreamResponse,
  encodeUnaryResponse,
  failureJson,
  methodEntry,
  methodFullKey,
} from "./rpc";

type AnyHandler = (
  request: unknown,
  context: {
    userId: string | undefined;
    request: Route["request"] extends () => infer R ? R : never;
  },
) => unknown;

function mergePrefs(
  current: UserPreferences,
  patch: UserPreferencesPatch,
): UserPreferences {
  return userPreferencesSchema.parse({
    settings: { ...current.settings, ...patch.settings },
    appearance: { ...current.appearance, ...patch.appearance },
    layout: { ...current.layout, ...patch.layout },
    image: { ...current.image, ...patch.image },
    toolPermissions: { ...current.toolPermissions, ...patch.toolPermissions },
  });
}

export interface MockApp {
  sessions: SummaryInit[];
  chats: Map<string, SessionInit>;
  runtimes: Map<string, RuntimeInit>;
  models: ModelInit[];
  features: FeatureInit[];
  skills: SkillInit[];
  prefs: Map<string, UserPreferences>;
  ollamaConnected: boolean;

  /** Updates the default preferences used for any user not yet in `prefs`. */
  setDefaultPreferences(
    patch: MessageInitShape<typeof UpdatePreferencesRequestSchema>,
  ): void;

  /** Overrides a unary RPC handler. Last write wins. */
  on<I extends DescMessage, O extends DescMessage>(
    method: UnaryMethod<I, O>,
    handler: UnaryHandler<I, O>,
  ): void;

  /** Overrides a server-streaming RPC handler. Last write wins. */
  onStream<I extends DescMessage, O extends DescMessage>(
    method: ServerStreamingMethod<I, O>,
    handler: StreamHandler<I, O>,
  ): void;

  /** Configures a unary RPC to fail with a Connect error. */
  fail<I extends DescMessage, O extends DescMessage>(
    method: UnaryMethod<I, O>,
    code: string,
    message: string,
    errorCode?: keyof typeof ErrorCode,
  ): void;

  /** Registers an HTTP route handler for non-RPC URLs (e.g. external images). */
  onHttp(
    url: string | RegExp | ((url: URL) => boolean),
    handler: (route: Route) => Promise<void> | void,
  ): Promise<void>;

  /** Recorded decoded requests for `method`. */
  calls<I extends DescMessage, O extends DescMessage>(
    method: AnyMethod<I, O>,
  ): MessageShape<I>[];

  /** Resolves with the next decoded request sent to `method`. */
  nextCall<I extends DescMessage, O extends DescMessage>(
    method: AnyMethod<I, O>,
  ): Promise<MessageShape<I>>;

  /** Permits an expected browser console error matching `pattern`. */
  allowError(pattern: RegExp | string): void;

  /** Held EventService/Subscribe stream controls. */
  readonly events: {
    push(...events: EventInit[]): void;
    waitForSubscribe(): Promise<void>;
  };
}

export type MockAppController = {
  app: MockApp;
  dispose(): Promise<void>;
  unmockedCalls(): string[];
  isErrorAllowed(text: string): boolean;
};

export async function installMockApp(
  page: Page,
  defaultUserId: string,
): Promise<MockAppController> {
  let defaultPrefs = userPreferencesSchema.parse({});
  const prefs = new Map<string, UserPreferences>();
  const handlers = new Map<string, AnyHandler>();
  const recorded = new Map<string, unknown[]>();
  const waiters = new Map<string, Array<(req: unknown) => void>>();
  const unmocked: string[] = [];
  const allowedErrors: Array<RegExp | string> = [];
  let expectedHttpFailures = 0;

  // Held EventService/Subscribe stream state.
  let nextEventSeq = 1n;
  const queuedEvents: EventInit[] = [];
  let heldSubscribeRoute: Route | null = null;
  const subscribeWaiters: Array<() => void> = [];
  let disposed = false;

  const flushEventsToHeldRoute = () => {
    if (!heldSubscribeRoute || queuedEvents.length === 0) return;
    const route = heldSubscribeRoute;
    heldSubscribeRoute = null;
    const batch = queuedEvents.splice(0, queuedEvents.length);
    const messages = batch.map((event) => {
      const sequence =
        event.sequence && event.sequence > 0n ? event.sequence : nextEventSeq++;
      if (sequence >= nextEventSeq) nextEventSeq = sequence + 1n;
      return { event: { ...event, sequence } };
    });
    void route
      .fulfill({
        headers: { "Content-Type": "application/connect+json" },
        body: encodeStreamResponse(SubscribeResponseSchema, messages),
      })
      .catch(() => {});
  };

  const prefsFor = (userId: string | undefined): UserPreferences => {
    const key = userId ?? defaultUserId;
    return prefs.get(key) ?? defaultPrefs;
  };

  const savePrefs = (userId: string | undefined, next: UserPreferences) => {
    const key = userId ?? defaultUserId;
    prefs.set(key, next);
    return { preferences: toProto(next) };
  };

  const app: MockApp = {
    sessions: [],
    chats: new Map<string, SessionInit>(),
    runtimes: new Map<string, RuntimeInit>(),
    models: [ollamaModel("test", { name: "Test", lab: "Test" })],
    features: defaultFeatures(),
    skills: [],
    prefs,
    ollamaConnected: true,

    setDefaultPreferences(patch) {
      defaultPrefs = mergePrefs(
        userPreferencesSchema.parse({}),
        preferencesPatch(create(UpdatePreferencesRequestSchema, patch)),
      );
    },

    on(method, handler) {
      handlers.set(methodFullKey(method), handler as AnyHandler);
    },

    onStream(method, handler) {
      handlers.set(methodFullKey(method), handler as AnyHandler);
    },

    fail(method, code, message, errorCode) {
      expectedHttpFailures++;
      handlers.set(
        methodFullKey(method),
        () => new RpcFailure(code, message, errorCode),
      );
    },

    async onHttp(url, handler) {
      await page.route(url, handler);
    },

    calls(method) {
      return (recorded.get(methodFullKey(method)) ?? []) as MessageShape<
        typeof method.input
      >[];
    },

    nextCall(method) {
      const key = methodFullKey(method);
      return new Promise((resolve) => {
        const list = waiters.get(key) ?? [];
        list.push(resolve as (req: unknown) => void);
        waiters.set(key, list);
      });
    },

    allowError(pattern) {
      allowedErrors.push(pattern);
    },

    events: {
      push(...events) {
        if (events.length === 0) return;
        queuedEvents.push(...events);
        flushEventsToHeldRoute();
      },
      waitForSubscribe() {
        if (heldSubscribeRoute) return Promise.resolve();
        return new Promise<void>((resolve) => {
          subscribeWaiters.push(resolve);
        });
      },
    },
  };

  // Default bootstrap handlers (strict: only app-boot and explicitly mocked RPCs).
  app.on(PreferenceService.method.getPreferences, (_req, { userId }) => ({
    preferences: toProto(prefsFor(userId)),
  }));
  app.on(PreferenceService.method.updatePreferences, (req, { userId }) =>
    savePrefs(userId, mergePrefs(prefsFor(userId), preferencesPatch(req))),
  );
  app.on(PreferenceService.method.putPermissionRule, (req, { userId }) => {
    const current = prefsFor(userId);
    const rule = fromProtoRule(req.rule!);
    const rules = current.toolPermissions.rules.filter((r) => r.id !== rule.id);
    const index = current.toolPermissions.rules.findIndex(
      (r) => r.id === rule.id,
    );
    rules.splice(index < 0 ? rules.length : index, 0, rule);
    return savePrefs(userId, { ...current, toolPermissions: { rules } });
  });
  app.on(PreferenceService.method.deletePermissionRule, (req, { userId }) => {
    const current = prefsFor(userId);
    return savePrefs(userId, {
      ...current,
      toolPermissions: {
        rules: current.toolPermissions.rules.filter((r) => r.id !== req.ruleId),
      },
    });
  });

  app.on(SessionService.method.listSessions, () => ({
    sessions: app.sessions,
  }));
  app.on(SessionService.method.getSession, ({ id }) => {
    const chat = app.chats.get(id);
    return chat ? { session: { workspace: sandbox, ...chat, id } } : {};
  });
  app.on(SessionService.method.markViewed, () => ({}));

  app.on(AgentService.method.getRuntime, ({ sessionId }) => {
    const explicit = app.runtimes.get(sessionId);
    if (explicit) return explicit;
    return { history: app.chats.get(sessionId)?.history ?? [] };
  });

  app.on(ModelService.method.listModels, () => ({ models: app.models }));
  app.on(ProviderService.method.getOllamaHealth, () => ({
    connected: app.ollamaConnected,
  }));
  app.on(ProviderService.method.getOllamaConfig, () => ({}));
  app.on(FeatureService.method.listFeatures, () => ({
    features: app.features,
  }));
  app.on(SkillService.method.listSkills, () => ({ skills: app.skills }));
  app.on(WorkspaceService.method.listArtifacts, () => ({ entries: [] }));

  const subscribeKey = methodFullKey(EventService.method.subscribe);

  await page.route("**/api/rpc/**", async (route) => {
    if (disposed) {
      await route.abort().catch(() => {});
      return;
    }
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    const entry = methodEntry(pathname);
    if (!entry) {
      unmocked.push(`Unknown RPC path: ${pathname}`);
      await route.fulfill({
        status: 500,
        json: { code: "unimplemented", message: `Unknown RPC: ${pathname}` },
      });
      return;
    }

    const { method, key, fullKey } = entry;
    const decoded = decodeRequest(method, request);

    const list = recorded.get(fullKey) ?? [];
    list.push(decoded);
    recorded.set(fullKey, list);
    const pending = waiters.get(fullKey);
    if (pending && pending.length > 0) {
      pending.shift()!(decoded);
    }

    // Held EventService/Subscribe stream (unless explicitly overridden).
    if (fullKey === subscribeKey && !handlers.has(subscribeKey)) {
      if (disposed) {
        await route.fulfill({
          headers: { "Content-Type": "application/connect+json" },
          body: encodeStreamResponse(SubscribeResponseSchema, []),
        });
        return;
      }
      if (heldSubscribeRoute) {
        const previous = heldSubscribeRoute;
        heldSubscribeRoute = null;
        void previous
          .fulfill({
            headers: { "Content-Type": "application/connect+json" },
            body: encodeStreamResponse(SubscribeResponseSchema, []),
          })
          .catch(() => {});
      }
      heldSubscribeRoute = route;
      const resolvers = subscribeWaiters.splice(0, subscribeWaiters.length);
      for (const resolve of resolvers) resolve();
      flushEventsToHeldRoute();
      return;
    }

    const handler = handlers.get(fullKey);
    if (!handler) {
      unmocked.push(key);
      await route.fulfill({
        status: 500,
        json: {
          code: "unimplemented",
          message: `Unmocked RPC: ${key}`,
        },
      });
      return;
    }

    const result = await handler(decoded, {
      userId: request.headers()["x-euler-user-id"],
      request,
    });

    if (result instanceof RpcFailure) {
      expectedHttpFailures++;
      await route.fulfill({
        status: HTTP_STATUS[result.code] ?? 500,
        json: failureJson(result),
      });
      return;
    }

    if (method.methodKind === "unary") {
      await route.fulfill({
        json: encodeUnaryResponse(method.output, result),
      });
      return;
    }

    await route.fulfill({
      headers: { "Content-Type": "application/connect+json" },
      body: encodeStreamResponse(method.output, result as unknown[]),
    });
  });

  return {
    app,
    async dispose() {
      disposed = true;
      if (heldSubscribeRoute) {
        const route = heldSubscribeRoute;
        heldSubscribeRoute = null;
        await route
          .fulfill({
            headers: { "Content-Type": "application/connect+json" },
            body: encodeStreamResponse(SubscribeResponseSchema, []),
          })
          .catch(() => {});
      }
    },
    unmockedCalls() {
      return [...new Set(unmocked)];
    },
    isErrorAllowed(text: string) {
      if (
        expectedHttpFailures > 0 &&
        text.startsWith(
          "Failed to load resource: the server responded with a status of",
        )
      ) {
        return true;
      }
      return allowedErrors.some((pattern) =>
        typeof pattern === "string"
          ? text.includes(pattern)
          : pattern.test(text),
      );
    },
  };
}
