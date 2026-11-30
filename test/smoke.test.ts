import { expect, test } from "bun:test";
import plugin from "../src/index";

test("plugin entry keeps a stable id", () => {
  expect(plugin.id).toBe("tower");
});

test("plugin entry exposes setup", () => {
  expect(typeof plugin.setup).toBe("function");
});
