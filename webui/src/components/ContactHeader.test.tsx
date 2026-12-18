import { describe, expect, test } from "vitest";
import { parseContactString } from "./ContactHeader";

describe("parseContactString", () => {
  test("keeps a bare email address intact", () => {
    expect(parseContactString("alice@example.com")[0]).toMatchObject({
      name: "alice",
      email: "alice@example.com",
    });
  });

  test("parses a display name and email address", () => {
    expect(parseContactString("Alice <alice@example.com>")[0]).toMatchObject({
      name: "Alice",
      email: "alice@example.com",
    });
  });
});
