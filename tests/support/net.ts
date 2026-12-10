export type NetMatcher =
  | string
  | RegExp
  | ((url: URL, method: string, init?: RequestInit) => boolean);

export type NetHandler = (request: {
  url: URL;
  method: string;
  headers: Headers;
  body: BodyInit | null | undefined;
  signal: AbortSignal | null | undefined;
  input: string | URL | Request;
  init?: RequestInit;
  json<T = unknown>(): T;
  text(): string;
}) => Response | Promise<Response>;

type Route = {
  matcher: NetMatcher;
  handler: NetHandler;
};

export class UnroutedRequestError extends Error {
  constructor(method: string, url: string) {
    super(`UnroutedRequest: ${method} ${url}`);
    this.name = "UnroutedRequestError";
  }
}

const originalFetch = globalThis.fetch.bind(globalThis);
const routes: Route[] = [];

function isLoopback(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return (
    host === "127.0.0.1" ||
    host === "localhost" ||
    host === "::1" ||
    host === "[::1]"
  );
}

function matches(
  matcher: NetMatcher,
  url: URL,
  method: string,
  init?: RequestInit,
): boolean {
  if (typeof matcher === "string") return url.href === matcher;
  if (matcher instanceof RegExp) return matcher.test(url.href);
  return matcher(url, method, init);
}

function toUrlAndMethod(
  input: string | URL | Request,
  init?: RequestInit,
): {
  url: URL;
  method: string;
  headers: Headers;
  body: BodyInit | null | undefined;
  signal: AbortSignal | null | undefined;
} {
  if (input instanceof Request) {
    const headers = new Headers(input.headers);
    if (init?.headers) {
      new Headers(init.headers).forEach((v, k) => headers.set(k, v));
    }
    return {
      url: new URL(input.url),
      method: (init?.method ?? input.method ?? "GET").toUpperCase(),
      headers,
      body: init?.body ?? input.body,
      signal: init?.signal ?? input.signal,
    };
  }
  return {
    url: input instanceof URL ? input : new URL(input, "http://relative.test"),
    method: (init?.method ?? "GET").toUpperCase(),
    headers: new Headers(init?.headers),
    body: init?.body,
    signal: init?.signal,
  };
}

async function dispatchFetch(
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const req = toUrlAndMethod(input, init);
  if (isLoopback(req.url)) {
    return originalFetch(input, init);
  }
  for (let i = routes.length - 1; i >= 0; i--) {
    const route = routes[i]!;
    if (matches(route.matcher, req.url, req.method, init)) {
      return await route.handler({
        ...req,
        input,
        init,
        text() {
          if (typeof req.body === "string") return req.body;
          if (req.body instanceof Uint8Array) {
            return new TextDecoder().decode(req.body);
          }
          if (req.body instanceof ArrayBuffer) {
            return new TextDecoder().decode(new Uint8Array(req.body));
          }
          return "";
        },
        json<T = unknown>() {
          const raw =
            typeof req.body === "string"
              ? req.body
              : req.body instanceof Uint8Array
                ? new TextDecoder().decode(req.body)
                : req.body instanceof ArrayBuffer
                  ? new TextDecoder().decode(new Uint8Array(req.body))
                  : "{}";
          return JSON.parse(raw || "{}") as T;
        },
      });
    }
  }
  throw new UnroutedRequestError(req.method, req.url.href);
}

export const net = {
  install(): void {
    (globalThis as unknown as { fetch: typeof fetch }).fetch =
      dispatchFetch as typeof fetch;
  },
  on(matcher: NetMatcher, handler: NetHandler): () => void {
    const route: Route = { matcher, handler };
    routes.push(route);
    return () => {
      const idx = routes.indexOf(route);
      if (idx !== -1) routes.splice(idx, 1);
    };
  },
  json(matcher: NetMatcher, body: unknown, status = 200): () => void {
    return net.on(matcher, () => Response.json(body, { status }));
  },
  clear(): void {
    routes.length = 0;
  },
  originalFetch,
};
