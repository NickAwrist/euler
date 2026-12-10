import { expect, test } from "bun:test";
import { watchEvents } from "../support/events";
import { useScriptedModel } from "../support/model";
import { newUser } from "../support/users";

test("PreviewPrompt matches the system prompt sent to the model", async () => {
  const { api } = newUser();
  const model = useScriptedModel();
  model.reply({ text: "Done." });

  const events = await watchEvents(api);
  const { id } = await api.sessions.createSession({ model: model.id });
  await api.skills.createSkill({
    skill: {
      name: "prompt-check",
      description: "Check prompts",
      instructions: "Verify every instruction.",
      userInvocable: true,
      disableModelInvocation: false,
    },
  });

  const message = "Use $prompt-check";
  const metadata = {
    name: "Alice",
    location: "Wonderland",
    preferredFormats: "markdown tables",
    systemPrompt:
      "Follow these instructions.\n{{PERSONALIZATION}}\n{{SESSION_DIRECTORY}}\n{{OS}}",
    includeCurrentDate: false,
  };

  const { systemPrompt } = await api.debug.previewPrompt({ message, metadata });
  expect(systemPrompt).toStartWith("Follow these instructions.");
  expect(systemPrompt).toContain("User name: Alice");
  expect(systemPrompt).toContain("Location: Wonderland");
  expect(systemPrompt).toContain("Preferred response format: markdown tables");
  expect(systemPrompt).toContain("Verify every instruction.");
  expect(systemPrompt).toContain("<tool_format>");
  expect(systemPrompt).not.toContain("Current date:");

  await api.agent.sendMessage({
    sessionId: id,
    content: message,
    settings: { metadata, model: model.id },
  });
  await events.next((event) => event.payload.case === "activationEnded");

  expect(model.requests).toHaveLength(1);
  expect(model.requests[0]?.body.messages[0]).toEqual({
    role: "system",
    content: systemPrompt,
  });
});
