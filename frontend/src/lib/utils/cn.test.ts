import { test } from "node:test";
import assert from "node:assert/strict";
const modulePath: string = "./cn.ts";
const cnModule = await import(modulePath) as typeof import("./cn");
const { cn } = cnModule;

test("custom type sizes preserve semantic colors while replacing font sizes", () => {
  const value = cn("text-sm text-primary-foreground", "text-body-sm");
  assert.match(value, /text-primary-foreground/);
  assert.match(value, /text-body-sm/);
  assert.doesNotMatch(value, /(?:^| )text-sm(?: |$)/);
});

test("recipes merge with the same rules as cn", () => {
  const { tv } = cnModule;
  const recipe = tv({
    base: "rounded text-sm text-primary-foreground outline-hidden",
    variants: { size: { sm: "text-body-sm rounded-md", default: "" } },
  });
  const value = recipe({ size: "sm" });
  assert.match(value, /text-primary-foreground/);
  assert.match(value, /text-body-sm/);
  assert.match(value, /rounded-md/);
  assert.doesNotMatch(value, /(?:^| )(?:text-sm|rounded)(?: |$)/);
  assert.equal(recipe({ size: "sm", class: "text-caption" }).includes("text-body-sm"), false);
});
