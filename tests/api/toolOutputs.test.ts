import { expect, test } from "bun:test";
import { setBraveSearchApiKey } from "../../src/db";
import { Message_Role } from "../../src/gen/euler/v1/sessions_pb";
import { watchEvents } from "../support/events";
import { TINY_PNG_BASE64, useScriptedModel } from "../support/model";
import { net } from "../support/net";
import { newUser } from "../support/users";

test("tool outputs attach deduplicated search sources and generated images to the persisted reply", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  setBraveSearchApiKey("brave-test-key");

  net.json(/^https:\/\/api\.search\.brave\.com\//, {
    web: {
      results: [
        {
          title: "Mocked Search Result 1",
          url: "https://example.com/result1",
          description: "A lighthouse search result.",
        },
      ],
    },
  });
  net.json("https://openrouter.ai/api/v1/images/models", {
    data: [
      {
        id: "black-forest-labs/flux.2-pro",
        name: "Black Forest Labs: FLUX.2 Pro",
        supported_parameters: { aspect_ratio: { values: ["1:1", "16:9"] } },
      },
    ],
  });
  net.json("https://openrouter.ai/api/v1/images", {
    data: [{ b64_json: TINY_PNG_BASE64, media_type: "image/png" }],
    usage: { prompt_tokens: 10, completion_tokens: 0, cost: 0.03 },
  });

  model.reply(
    {
      tools: [
        { id: "c1", name: "web_search", args: { query: "lighthouses" } },
        { id: "c2", name: "web_search", args: { query: "lighthouses" } },
        { id: "c3", name: "generate_image", args: { prompt: "a lighthouse" } },
      ],
    },
    { text: "Here is the lighthouse and my sources." },
    { text: "You're welcome!" },
  );

  const events = await watchEvents(api);
  const { id: sessionId } = await api.sessions.createSession({
    model: model.id,
  });

  await api.agent.sendMessage({
    sessionId,
    content: "Research lighthouses",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");

  const expected = [
    {
      kind: {
        case: "webSource",
        value: {
          title: "Mocked Search Result 1",
          url: "https://example.com/result1",
        },
      },
    },
    {
      kind: {
        case: "image",
        value: { name: "a-lighthouse.png", mimeType: "image/png" },
      },
    },
  ];
  const firstHistory =
    (await api.sessions.getSession({ id: sessionId })).session?.history ?? [];
  expect(firstHistory.at(-1)).toMatchObject({
    role: Message_Role.ASSISTANT,
    content: "Here is the lighthouse and my sources.",
    attachments: expected,
  });

  const imageAttachment = firstHistory
    .at(-1)
    ?.attachments.find((a) => a.kind.case === "image");
  expect(imageAttachment?.kind.case).toBe("image");
  if (imageAttachment?.kind.case === "image") {
    const data = await api.attachments.getAttachmentData({
      id: imageAttachment.kind.value.id,
    });
    expect(data.mimeType).toBe("image/png");
    expect(data.data.byteLength).toBeGreaterThan(0);
  }

  await api.agent.sendMessage({
    sessionId,
    content: "Thanks",
    settings: { model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");

  const secondHistory =
    (await api.sessions.getSession({ id: sessionId })).session?.history ?? [];
  expect(secondHistory[1]?.attachments).toMatchObject(expected);
  expect(secondHistory[1]?.attachments).toHaveLength(2);
});
