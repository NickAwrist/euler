import { describe, expect, test } from "bun:test";
import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { SessionSummarySchema } from "../../../src/gen/euler/v1/sessions_pb";
import {
  formatSessionTime,
  groupSessionsByDate,
} from "../../../ui/components/Sidebar/sessionDates";

const now = Date.UTC(2026, 8, 25, 9, 30);

function session(id: string, updatedAtMs: number) {
  return create(SessionSummarySchema, {
    id,
    preview: id,
    updatedAt: timestampFromDate(new Date(updatedAtMs)),
  });
}

describe("session dates", () => {
  test("groups by calendar day rather than elapsed hours", () => {
    const groups = groupSessionsByDate(
      [
        session("this-morning", Date.UTC(2026, 8, 25, 0, 5)),
        session("late-last-night", Date.UTC(2026, 8, 24, 23, 55)),
        session("last-week", Date.UTC(2026, 8, 18, 12)),
        session("last-month", Date.UTC(2026, 7, 30, 12)),
        session("last-year", Date.UTC(2025, 8, 25, 12)),
      ],
      now,
    );

    expect(
      groups.map((group) => [group.label, group.sessions.map((s) => s.id)]),
    ).toEqual([
      ["Today", ["this-morning"]],
      ["Yesterday", ["late-last-night"]],
      ["Previous 7 days", ["last-week"]],
      ["Previous 30 days", ["last-month"]],
      ["Older", ["last-year"]],
    ]);
  });

  test("uses relative times for recent chats and dates for older ones", () => {
    expect(formatSessionTime(now - 30_000, now, "en-US")).toBe("Just now");
    expect(formatSessionTime(now - 5 * 60_000, now, "en-US")).toMatch(/5 min/);
    expect(formatSessionTime(now - 3 * 3_600_000, now, "en-US")).toMatch(
      /3 hr/,
    );
    expect(formatSessionTime(now - 2 * 86_400_000, now, "en-US")).toMatch(
      /2 days/,
    );
    expect(formatSessionTime(Date.UTC(2026, 8, 3), now, "en-US")).toBe("Sep 3");
    expect(formatSessionTime(Date.UTC(2025, 8, 3), now, "en-US")).toBe(
      "Sep 3, 2025",
    );
  });
});
