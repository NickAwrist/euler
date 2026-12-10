import { expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import {
  MessageSchema,
  Message_Role,
} from "../../../src/gen/euler/v1/sessions_pb";
import {
  formatRunTranscript,
  transcriptFileName,
} from "../../../ui/lib/formatRunTranscript";

function transcriptMessage(
  role: "user" | "assistant" | "event",
  content: string,
) {
  const roles = {
    user: Message_Role.USER,
    assistant: Message_Role.ASSISTANT,
    event: Message_Role.EVENT,
  };
  return create(MessageSchema, { role: roles[role], content });
}

test("transcript has a metadata header and labels workspace events separately", () => {
  const transcript = formatRunTranscript(
    [
      transcriptMessage("user", "Hi"),
      transcriptMessage("event", "Working directory changed to /tmp/ux-dir"),
      transcriptMessage("assistant", "Hello"),
    ],
    {
      title: "Greeting",
      exportedAt: new Date("2026-09-25T12:00:00.000Z"),
      model: "ollama:llama3",
      streamingAssistant: "More",
    },
  );
  expect(transcript).toBe(
    [
      "# Greeting",
      "- Exported: 2026-09-25T12:00:00.000Z\n- Model: ollama:llama3",
      "USER\n===\nHi",
      "EVENT\n===\nWorking directory changed to /tmp/ux-dir",
      "MODEL\n===\nHello",
      "MODEL\n===\nMore",
    ].join("\n\n"),
  );
});

test("transcript file names are slugs of the chat title", () => {
  expect(transcriptFileName("$haiku-writer about a local LLM ...")).toBe(
    "haiku-writer-about-a-local-llm.md",
  );
  expect(transcriptFileName("Café / notes")).toBe("café-notes.md");
  expect(transcriptFileName("???")).toBe("chat.md");
});
