import { describe, expect, test } from "bun:test";
import {
  buildThinkingOptions,
  hasConfigurableThinking,
  normalizeThinkingTier,
  resolveEffectiveThinkingEffort,
} from "../../../ui/lib/thinkingLevel";

describe("ThinkingLevelBar options builder", () => {
  test("generates options including Off for non-mandatory reasoning models", () => {
    const options = buildThinkingOptions({
      mandatory: false,
      defaultEnabled: true,
      supportedEfforts: ["high", "medium", "low"],
      defaultEffort: "high",
    });

    expect(options).toEqual([
      { value: "off", label: "Off", level: 0, isDefault: false },
      { value: "low", label: "Low", level: 2, isDefault: false },
      { value: "medium", label: "Medium", level: 3, isDefault: false },
      { value: "high", label: "High", level: 4, isDefault: true },
    ]);
  });

  test("excludes Off when reasoning is mandatory", () => {
    const options = buildThinkingOptions({
      mandatory: true,
      defaultEnabled: true,
      supportedEfforts: ["max", "high", "medium", "low"],
      defaultEffort: "medium",
    });

    expect(options.map((o) => o.value)).toEqual([
      "low",
      "medium",
      "high",
      "max",
    ]);
    expect(options.some((o) => o.value === "off")).toBeFalse();
    expect(options.find((o) => o.value === "medium")?.isDefault).toBeTrue();
  });

  test("returns empty options when reasoning is mandatory with no tiers", () => {
    const options = buildThinkingOptions({
      mandatory: true,
      defaultEnabled: true,
      supportedEfforts: [],
    });
    expect(options).toEqual([]);
    expect(
      hasConfigurableThinking({
        mandatory: true,
        defaultEnabled: true,
        supportedEfforts: [],
      }),
    ).toBeFalse();
    expect(
      resolveEffectiveThinkingEffort({
        mandatory: true,
        defaultEnabled: true,
        supportedEfforts: [],
      }),
    ).toBeUndefined();
  });

  test("does not duplicate Off when supported_efforts includes none", () => {
    const options = buildThinkingOptions({
      mandatory: false,
      defaultEnabled: false,
      supportedEfforts: ["none", "high"],
      defaultEffort: "none",
    });

    expect(options).toEqual([
      { value: "none", label: "Off", level: 0, isDefault: true },
      { value: "high", label: "High", level: 4, isDefault: false },
    ]);
  });

  test("generates binary toggle when supportedEfforts is empty and mandatory is false", () => {
    const nonMandatory = buildThinkingOptions({
      mandatory: false,
      defaultEnabled: true,
      supportedEfforts: [],
    });

    expect(nonMandatory).toEqual([
      { value: "off", label: "Off", level: 0, isDefault: false },
      { value: "on", label: "On", level: 3, isDefault: true },
    ]);
    expect(
      hasConfigurableThinking({
        mandatory: false,
        defaultEnabled: true,
        supportedEfforts: [],
      }),
    ).toBeTrue();
  });

  test("resolves effective thinking effort accurately", () => {
    const tiered = {
      mandatory: false,
      defaultEnabled: true,
      supportedEfforts: ["high", "medium", "low"],
      defaultEffort: "high",
    };

    // User preference matches case-insensitively
    expect(resolveEffectiveThinkingEffort(tiered, "LOW")).toBe("low");
    expect(resolveEffectiveThinkingEffort(tiered, "OFF")).toBe("off");

    // Falls back to default effort
    expect(resolveEffectiveThinkingEffort(tiered, null)).toBe("high");

    // Falls back to high when defaultEnabled is true but defaultEffort is undefined
    const noDefaultEffort = {
      mandatory: false,
      defaultEnabled: true,
      supportedEfforts: ["high", "medium", "low"],
    };
    expect(resolveEffectiveThinkingEffort(noDefaultEffort, null)).toBe("high");

    // Falls back to off when defaultEnabled is false
    const defaultOff = {
      mandatory: false,
      defaultEnabled: false,
      supportedEfforts: ["high", "medium", "low"],
    };
    expect(resolveEffectiveThinkingEffort(defaultOff, null)).toBe("off");
  });

  test("normalizeThinkingTier normalizes effort strings and levels accurately", () => {
    // Strings case-insensitively
    expect(normalizeThinkingTier("OFF")).toBe("off");
    expect(normalizeThinkingTier("none")).toBe("off");
    expect(normalizeThinkingTier("minimal")).toBe("low");
    expect(normalizeThinkingTier("low")).toBe("low");
    expect(normalizeThinkingTier("medium")).toBe("medium");
    expect(normalizeThinkingTier("on")).toBe("medium");
    expect(normalizeThinkingTier("high")).toBe("high");
    expect(normalizeThinkingTier("xhigh")).toBe("xhigh");
    expect(normalizeThinkingTier("max")).toBe("max");

    // Level fallback when effort is unknown or absent
    expect(normalizeThinkingTier(undefined, 0)).toBe("off");
    expect(normalizeThinkingTier(null, 1)).toBe("low");
    expect(normalizeThinkingTier(null, 2)).toBe("low");
    expect(normalizeThinkingTier(null, 3)).toBe("medium");
    expect(normalizeThinkingTier(null, 4)).toBe("high");
    expect(normalizeThinkingTier(null, 5)).toBe("xhigh");
    expect(normalizeThinkingTier(null, 6)).toBe("max");
    expect(normalizeThinkingTier("custom", 6)).toBe("max");
    expect(normalizeThinkingTier(undefined, undefined)).toBe("off");

    // Prototype safety
    expect(normalizeThinkingTier("toString")).toBe("off");
    expect(normalizeThinkingTier("valueOf")).toBe("off");
    expect(normalizeThinkingTier("constructor")).toBe("off");
  });

  test("resolves off and none interoperably across user preferences and model defaults", () => {
    const modelWithNone = {
      mandatory: false,
      defaultEnabled: true,
      supportedEfforts: ["none", "low", "high"],
      defaultEffort: "high",
    };

    // User preference "off" correctly matches option "none"
    expect(resolveEffectiveThinkingEffort(modelWithNone, "off")).toBe("none");

    const modelWithOff = {
      mandatory: false,
      defaultEnabled: true,
      supportedEfforts: ["off", "low", "high"],
      defaultEffort: "high",
    };

    // User preference "none" correctly matches option "off"
    expect(resolveEffectiveThinkingEffort(modelWithOff, "none")).toBe("off");
  });
});
