import { expect, test } from "bun:test";
import { MANAGE_SUBAGENTS_SKILL_NAME } from "../../src/skills/defaults";
import { Code, rpcCode, rpcError } from "../support/rpc";
import { newUser } from "../support/users";

const fields = {
  name: "release-notes",
  description: "Draft release notes from merged changes.",
  instructions: "Group changes by user impact.",
  userInvocable: true,
  disableModelInvocation: false,
};

test("skills CRUD validates fields and scopes skills to the requesting user", async () => {
  const { api } = newUser();
  const other = newUser().api;

  for (const [skill, message] of [
    [
      { ...fields, name: "Bad Skill" },
      "name must use lowercase letters, numbers, and single hyphens only",
    ],
    [{ ...fields, name: " " }, "name is required"],
    [
      { ...fields, name: "a".repeat(65) },
      "name must be 64 characters or fewer",
    ],
    [{ ...fields, description: "" }, "description is required"],
    [
      { ...fields, description: "a".repeat(501) },
      "description must be 500 characters or fewer",
    ],
    [{ ...fields, instructions: "\n" }, "instructions are required"],
  ] as const) {
    const error = await rpcError(api.skills.createSkill({ skill }));
    expect(error.code).toBe(Code.InvalidArgument);
    expect(error.rawMessage).toBe(message);
  }

  const { skill } = await api.skills.createSkill({
    skill: { ...fields, name: " release-notes " },
  });
  expect(skill).toMatchObject({
    name: "release-notes",
    userInvocable: true,
    disableModelInvocation: false,
  });
  expect(await rpcCode(api.skills.createSkill({ skill: fields }))).toBe(
    Code.FailedPrecondition,
  );

  expect((await api.skills.listSkills({})).skills).toMatchObject([
    { name: MANAGE_SUBAGENTS_SKILL_NAME },
    { id: skill!.id, name: "release-notes" },
  ]);
  expect((await other.skills.listSkills({})).skills).toMatchObject([
    { name: MANAGE_SUBAGENTS_SKILL_NAME },
  ]);

  const updated = await api.skills.updateSkill({
    id: skill!.id,
    skill: {
      ...fields,
      description: "Draft concise release notes.",
      instructions: "Lead with user-visible changes.",
      disableModelInvocation: true,
    },
  });
  expect(updated.skill).toMatchObject({
    id: skill!.id,
    instructions: "Lead with user-visible changes.",
    userInvocable: true,
    disableModelInvocation: true,
  });
  expect(
    (await api.skills.getSkill({ id: skill!.id })).skill?.description,
  ).toBe("Draft concise release notes.");

  expect(await rpcCode(other.skills.deleteSkill({ id: skill!.id }))).toBe(
    Code.NotFound,
  );
  expect(await rpcCode(other.skills.getSkill({ id: skill!.id }))).toBe(
    Code.NotFound,
  );
  await api.skills.deleteSkill({ id: skill!.id });
  expect(await rpcCode(api.skills.getSkill({ id: skill!.id }))).toBe(
    Code.NotFound,
  );
});
