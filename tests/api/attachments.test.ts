import { describe, expect, test } from "bun:test";
import { watchEvents } from "../support/events";
import { TINY_PNG_BYTES, useScriptedModel } from "../support/model";
import { Code, rpcCode } from "../support/rpc";
import { newUser } from "../support/users";

describe("image attachments", () => {
  test("uploads, sends, persists, and protects an image", async () => {
    const user = newUser();
    const other = newUser();
    const model = useScriptedModel();
    model.reply({ text: "I see a tiny PNG." });

    const events = await watchEvents(user.api);
    const { id: sessionId } = await user.api.sessions.createSession({
      model: model.id,
    });

    const { attachment } = await user.api.attachments.createAttachment({
      sessionId,
      filename: "folder/sample.png",
      mimeType: "image/png",
      data: TINY_PNG_BYTES,
    });
    expect(attachment).toMatchObject({
      name: "sample.png",
      mimeType: "image/png",
      size: TINY_PNG_BYTES.byteLength,
    });
    const id = attachment!.id;

    const read = await user.api.attachments.getAttachmentData({ id });
    expect(read.mimeType).toBe("image/png");
    expect(read.data).toEqual(TINY_PNG_BYTES);
    expect(await rpcCode(other.api.attachments.getAttachmentData({ id }))).toBe(
      Code.NotFound,
    );
    expect(await rpcCode(other.api.attachments.deleteAttachment({ id }))).toBe(
      Code.NotFound,
    );

    expect(
      await rpcCode(
        user.api.attachments.createAttachment({
          sessionId,
          filename: "fake.png",
          mimeType: "image/png",
          data: new TextEncoder().encode("not an image"),
        }),
      ),
    ).toBe(Code.InvalidArgument);
    expect(
      await rpcCode(
        other.api.attachments.createAttachment({
          sessionId,
          filename: "sample.png",
          mimeType: "image/png",
          data: TINY_PNG_BYTES,
        }),
      ),
    ).toBe(Code.NotFound);
    expect(
      await rpcCode(
        user.api.attachments.createAttachment({
          sessionId,
          filename: "huge.png",
          mimeType: "image/png",
          data: new Uint8Array(8 * 1024 * 1024 + 1),
        }),
      ),
    ).toBe(Code.InvalidArgument);

    await user.api.agent.sendMessage({
      sessionId,
      content: "What is in this image?",
      attachmentIds: [id],
      settings: { model: model.id },
    });
    await events.next((event) => event.payload.case === "activationEnded");

    const { session } = await user.api.sessions.getSession({ id: sessionId });
    expect(session?.history[0]?.attachments).toMatchObject([
      { kind: { case: "image", value: attachment } },
    ]);
    expect(session?.modelMessages[0]?.images).toEqual([
      {
        id,
        kind: "image",
        name: "sample.png",
        mimeType: "image/png",
        size: TINY_PNG_BYTES.byteLength,
      },
    ]);
    expect(JSON.stringify(session?.modelMessages)).not.toContain("iVBOR");
  });
});
