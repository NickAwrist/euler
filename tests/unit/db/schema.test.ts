import { expect, test } from "bun:test";
import { getDb } from "../../../src/db/connection";
import { createSchema } from "../../../src/db/schema";
import {
  getUserPreferences,
  updateUserPreferences,
} from "../../../src/db/userPreferences";
import { newUser } from "../../support/users";

test("startup schema creation preserves saved preferences", () => {
  const { id: owner } = newUser();
  updateUserPreferences(owner, {
    settings: { defaultModel: "persisted" },
  });
  createSchema(getDb());
  expect(getUserPreferences(owner)?.settings.defaultModel).toBe("persisted");
});
