import { expect, test } from "bun:test";
import { gpuWaitLabel } from "../../../src/texel/waitLabel";

test("names who has the GPU, and calls Euler's own work another chat", () => {
  expect(gpuWaitLabel([])).toBe("Waiting for the GPU");
  expect(gpuWaitLabel(["frame", "frame"])).toBe(
    "Waiting for the GPU · Frame is using it",
  );
  expect(gpuWaitLabel(["euler"])).toBe(
    "Waiting for the GPU · Another chat is using it",
  );
  expect(gpuWaitLabel(["frame", "euler"])).toBe(
    "Waiting for the GPU · Frame and another chat are using it",
  );
});
