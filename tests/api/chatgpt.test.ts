import { expect, test } from "bun:test";
import { Code, rpc, rpcCode, rpcError } from "../support/rpc";
import { newUser } from "../support/users";

test("ChatGPT auth RPCs require a UUID and validate callback URLs", async () => {
  const { api } = newUser();
  expect(await rpcCode(rpc(null).providers.getChatGptStatus({}))).toBe(
    Code.InvalidArgument,
  );
  const { status } = await api.providers.getChatGptStatus({});
  expect(status).toMatchObject({ connected: false, planEnabled: false });
  expect([status?.email, status?.name, status?.picture]).toEqual([
    undefined,
    undefined,
    undefined,
  ]);
  const login = await api.providers.startChatGptLogin({});
  expect(new URL(login.authorizationUrl).hostname).toBe("auth.openai.com");
  expect(
    await rpcCode(
      api.providers.finishChatGptLogin({
        callbackUrl: "https://auth.example.test/callback?code=a&state=wrong",
      }),
    ),
  ).toBe(Code.InvalidArgument);
  expect(
    await rpcCode(api.providers.finishChatGptLogin({ callbackUrl: "no" })),
  ).toBe(Code.InvalidArgument);
  expect((await api.providers.getChatGptStatus({})).status?.connected).toBe(
    false,
  );
});

test("sending with a disconnected ChatGPT model fails before starting a run", async () => {
  const { api } = newUser();
  const { id } = await api.sessions.createSession({});
  const error = await rpcError(
    api.agent.sendMessage({
      sessionId: id,
      content: "Hello",
      settings: { model: "chatgpt:gpt-example" },
    }),
  );
  expect(error.code).toBe(Code.InvalidArgument);
  expect(error.rawMessage).toBe(
    "Connect ChatGPT in Settings before using this model",
  );
});
