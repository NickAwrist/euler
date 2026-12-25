const MAX_BODY_BYTES = 64 * 1024;
const BODY_TIMEOUT_MS = 5_000;
const MAX_REASON_LENGTH = 1_000;

/**
 * The provider's own reason from an error payload, or undefined without one.
 * `secret` is the credential the request was sent with, which some providers
 * echo back.
 */
export function providerReason(
  payload: unknown,
  secret: string,
): string | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  const { error } = payload as { error?: unknown };
  const reason =
    error && typeof error === "object"
      ? (error as { message?: unknown }).message
      : error;
  if (typeof reason !== "string" || !reason.trim()) return undefined;
  return reason
    .trim()
    .replaceAll(secret, "[redacted]")
    .replace(/\bBearer\s+\S+/gi, "[redacted]")
    .slice(0, MAX_REASON_LENGTH);
}

/** Reads a JSON body up to a size and time limit; anything else is null. */
async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const cancel = () => reader.cancel().catch(() => {});
  const timer = setTimeout(cancel, BODY_TIMEOUT_MS);
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return JSON.parse(text + decoder.decode());
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) return null;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    await cancel();
  }
}

/** The message for a failed provider response: its reason, or its status. */
export async function failedResponseMessage(
  response: Response,
  label: string,
  secret: string,
): Promise<string> {
  return (
    providerReason(await readJson(response), secret) ??
    `${label} request failed (${response.status})`
  );
}
