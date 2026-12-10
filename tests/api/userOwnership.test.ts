import { expect, test } from "bun:test";
import { Code, rpc, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

test("browser UUID ownership isolates chats while provider configs stay shared", async () => {
  const a = newUser().api;
  const b = newUser().api;
  expect(await rpcCode(rpc(null).sessions.listSessions({}))).toBe(
    Code.InvalidArgument,
  );
  expect(await rpcCode(rpc("not-a-uuid").sessions.listSessions({}))).toBe(
    Code.InvalidArgument,
  );

  const sessionA = await a.sessions.createSession({});
  expect((await b.sessions.listSessions({})).sessions).toEqual([]);
  expect(await rpcCode(b.sessions.getSession({ id: sessionA.id }))).toBe(
    Code.NotFound,
  );
  expect(await rpcCode(b.sessions.deleteSession({ id: sessionA.id }))).toBe(
    Code.NotFound,
  );
  expect(
    await rpcCode(
      b.agent.sendMessage({
        sessionId: sessionA.id,
        content: "Hello",
        settings: { model: "llama3:latest" },
      }),
    ),
  ).toBe(Code.NotFound);
  expect(await rpcCode(b.agent.getRuntime({ sessionId: sessionA.id }))).toBe(
    Code.NotFound,
  );

  await a.providers.updateOllamaConfig({ host: "http://global-ollama.test" });
  expect((await b.providers.getOllamaConfig({})).config).toMatchObject({
    host: "http://global-ollama.test",
  });
});
