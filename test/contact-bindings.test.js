import assert from "node:assert/strict";
import test from "node:test";
import { createDatabase } from "../src/db/driver.js";
import { initSchema } from "../src/db/index.js";
import {
  deleteContactBinding,
  getContactBinding,
  listContactBindings,
  normalizeContactName,
  resolveContact,
  upsertContactBinding,
} from "../src/services/contact-bindings.js";

function createDb() {
  const db = createDatabase(":memory:");
  initSchema(db);
  return db;
}

test("normalizes contact names without changing Chinese characters", () => {
  assert.equal(normalizeContactName("  ＷＡＮＧ  Hui  "), "wang hui");
  assert.equal(normalizeContactName(" 王  辉 "), "王 辉");
});

test("resolves an explicit email before a saved binding", () => {
  const candidates = [
    { name: "示例联系人", email: "contact1@example.invalid" },
    { name: "示例联系人", email: "contact2@example.invalid" },
  ];

  const result = resolveContact({
    name: "示例联系人",
    candidates,
    binding: { display_name: "示例联系人", email: "contact1@example.invalid" },
    explicitEmail: "contact2@example.invalid",
  });

  assert.equal(result.status, "explicit");
  assert.equal(result.contact.email, "contact2@example.invalid");
  assert.equal(result.bindingRequired, false);
});

test("uses a saved binding for duplicate candidates", () => {
  const result = resolveContact({
    name: "示例联系人",
    candidates: [
      { name: "示例联系人", email: "contact1@example.invalid" },
      { name: "示例联系人", email: "contact2@example.invalid" },
    ],
    binding: { display_name: "示例联系人", email: "contact1@example.invalid" },
  });

  assert.equal(result.status, "bound");
  assert.equal(result.contact.email, "contact1@example.invalid");
  assert.equal(result.bindingRequired, false);
});

test("requires an explicit choice for duplicate candidates without a binding", () => {
  const result = resolveContact({
    name: "示例联系人",
    candidates: [
      { name: "示例联系人", email: "contact1@example.invalid" },
      { name: "示例联系人", email: "contact2@example.invalid" },
    ],
  });

  assert.equal(result.status, "ambiguous");
  assert.equal(result.contact, null);
  assert.equal(result.bindingRequired, true);
});

test("persists, replaces, lists, and removes a binding", () => {
  const db = createDb();
  try {
    const first = upsertContactBinding(db, {
      displayName: " 示例联系人 ",
      email: "CONTACT1@EXAMPLE.INVALID",
    });
    assert.equal(first.email, "contact1@example.invalid");
    assert.equal(first.replaced, false);
    assert.equal(getContactBinding(db, "示例联系人").email, "contact1@example.invalid");

    const second = upsertContactBinding(db, {
      displayName: "示例联系人",
      email: "contact2@example.invalid",
    });
    assert.equal(second.replaced, true);
    assert.deepEqual(listContactBindings(db).map(({ display_name, email }) => ({ display_name, email })), [
      { display_name: "示例联系人", email: "contact2@example.invalid" },
    ]);

    assert.equal(deleteContactBinding(db, "示例联系人"), true);
    assert.equal(deleteContactBinding(db, "示例联系人"), false);
    assert.equal(getContactBinding(db, "示例联系人"), null);
  } finally {
    db.close();
  }
});
