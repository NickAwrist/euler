import { describe, expect, test } from "bun:test";
import { createSkillRow, getSkillByName } from "../../../src/db";
import { ManageSkillsTool } from "../../../src/tools/manage_skills";
import { newUser } from "../../support/users";

describe("manage_skills", () => {
  test("updates only the given fields of a skill hidden from agents", async () => {
    const owner = newUser().id;
    const tool = new ManageSkillsTool(owner);
    createSkillRow(owner, {
      name: "storytelling",
      description: "Write short stories.",
      instructions: "Use three acts.",
      user_invocable: true,
      disable_model_invocation: true,
    });

    const result = await tool.execute({
      action: "update",
      name: "storytelling",
      new_name: "story-writer",
      instructions: "Open with dialogue.",
    });

    expect(JSON.parse(result.text)).toEqual({
      name: "story-writer",
      description: "Write short stories.",
      instructions: "Open with dialogue.",
      user_invocable: true,
      disable_model_invocation: true,
    });
    expect(getSkillByName(owner, "storytelling")).toBeNull();
  });

  test("rejects invalid and duplicate skills without saving", async () => {
    const owner = newUser().id;
    const tool = new ManageSkillsTool(owner);
    createSkillRow(owner, {
      name: "release-notes",
      description: "Draft release notes.",
      instructions: "Group by impact.",
      user_invocable: true,
      disable_model_invocation: false,
    });

    const invalid = await tool.execute({
      action: "create",
      name: "Bad Name",
      description: "x",
      instructions: "y",
    });
    expect(invalid.text).toContain("lowercase letters");
    expect(getSkillByName(owner, "Bad Name")).toBeNull();

    const duplicate = await tool.execute({
      action: "create",
      name: "release-notes",
      description: "Another.",
      instructions: "Other.",
    });
    expect(duplicate.text).toBe(
      "Error: a skill named 'release-notes' already exists",
    );
    expect(getSkillByName(owner, "release-notes")?.instructions).toBe(
      "Group by impact.",
    );
  });

  test("only reaches the owner's skills", async () => {
    const owner = newUser().id;
    const otherOwner = newUser().id;
    const tool = new ManageSkillsTool(owner);
    createSkillRow(otherOwner, {
      name: "private-skill",
      description: "Private.",
      instructions: "Private instructions.",
      user_invocable: true,
      disable_model_invocation: false,
    });

    const result = await tool.execute({
      action: "delete",
      name: "private-skill",
    });

    expect(result.text).toStartWith("Error: skill 'private-skill' not found");
    expect(getSkillByName(otherOwner, "private-skill")).not.toBeNull();
  });
});
