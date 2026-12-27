import assert from "node:assert/strict";
import { describe, it } from "node:test";

// `node --test` strips types but resolves specifiers verbatim, so the runtime
// import needs the ".ts" extension that TypeScript rejects on a static import;
// hiding it behind a variable keeps both happy. Types come from the cast.
const schemaModule: string = "./userSchema.ts";
const { createUserSchema, editUserSchema } = (await import(schemaModule)) as typeof import("./userSchema");

type FormValues = Record<string, unknown>;

/** What the dialog submits when every box is filled in acceptably. */
const VALID: FormValues = {
  name: "Ada Lovelace",
  username: "ada.lovelace",
  email: "ada@example.com",
  access_level: "admin",
  active: true,
  password: "correct-horse-9",
  password_confirm: "correct-horse-9",
};

const payload = (overrides: FormValues = {}): FormValues => ({ ...VALID, ...overrides });

/**
 * Fields `createUserSchema` rejects `input` on, deduplicated the way the dialog
 * shows them: one message per box, however many rules that box broke.
 */
function rejectedFields(input: FormValues): string[] {
  const parsed = createUserSchema.safeParse(input);
  if (parsed.success) return [];
  return [...new Set(parsed.error.issues.map((issue) => issue.path[0]?.toString() ?? "_"))];
}

describe("createUserSchema", () => {
  it("accepts a fully populated payload", () => {
    const data = createUserSchema.parse(payload({ name: "  Ada Lovelace  " }));
    assert.equal(data.name, "Ada Lovelace");
    assert.equal(data.username, "ada.lovelace");
    assert.equal(data.email, "ada@example.com");
    assert.equal(data.access_level, "admin");
  });

  it("rejects a blank or whitespace-only name", () => {
    // The API's normalizeName throws on both, so neither may reach it.
    assert.deepEqual(rejectedFields(payload({ name: "" })), ["name"]);
    assert.deepEqual(rejectedFields(payload({ name: "   " })), ["name"]);
  });

  it("rejects a blank or malformed email", () => {
    assert.deepEqual(rejectedFields(payload({ email: "" })), ["email"]);
    assert.deepEqual(rejectedFields(payload({ email: "   " })), ["email"]);
    assert.deepEqual(rejectedFields(payload({ email: "ada@example" })), ["email"]);
  });

  it("rejects a username under three characters or outside the alphabet", () => {
    assert.deepEqual(rejectedFields(payload({ username: "ad" })), ["username"]);
    assert.deepEqual(rejectedFields(payload({ username: "Ada.Lovelace" })), ["username"]);
    assert.deepEqual(rejectedFields(payload({ username: "ada lovelace" })), ["username"]);
  });

  it("rejects a password the confirmation does not repeat", () => {
    assert.deepEqual(
      rejectedFields(payload({ password_confirm: "correct-horse-8" })),
      ["password_confirm"],
    );
  });
});

describe("editUserSchema", () => {
  const edited = (stored: { name: string; email: string }, overrides: FormValues) => {
    const parsed = editUserSchema(stored).safeParse(payload({ password: "", password_confirm: "", ...overrides }));
    return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path[0]?.toString() ?? "_");
  };
  const ada = { name: "Ada Lovelace", email: "ada@example.com" };

  it("asks for a name or an email that was cleared: the server would keep it and say nothing", () => {
    assert.deepEqual(edited(ada, {}), []);
    assert.deepEqual(edited(ada, { name: "  " }), ["name"]);
    assert.deepEqual(edited(ada, { email: "" }), ["email"]);
  });

  it("lets somebody without a name or an email keep it that way", () => {
    assert.deepEqual(edited({ name: "", email: "" }, { name: "", email: "" }), []);
  });
});
