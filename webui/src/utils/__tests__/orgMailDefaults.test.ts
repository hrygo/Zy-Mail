import { describe, expect, it } from "vitest";
import {
  composeAccountEmail,
  localPartOfAccount,
  normalizeEmailSuffix,
  readBuildOrgMailDefaults,
} from "../orgMailDefaults";

describe("orgMailDefaults", () => {
  it("has no built-in defaults in a public source/test build", () => {
    expect(readBuildOrgMailDefaults()).toBeNull();
  });

  it("normalizes the fixed account suffix", () => {
    expect(normalizeEmailSuffix(" @Example.com ")).toBe("example.com");
    expect(normalizeEmailSuffix("example.com")).toBe("example.com");
  });

  it("shows only the local part when the suffix is built in", () => {
    expect(localPartOfAccount("alice@example.com", "example.com")).toBe("alice");
    expect(localPartOfAccount("alice", "example.com")).toBe("alice");
    expect(localPartOfAccount("alice@other.example", "example.com")).toBe("alice");
    expect(localPartOfAccount("", "example.com")).toBe("");
  });

  it("composes the full account email with the fixed suffix", () => {
    expect(composeAccountEmail("alice", "example.com")).toBe("alice@example.com");
    expect(composeAccountEmail("Alice@EXAMPLE.COM", "example.com")).toBe("alice@example.com");
    expect(composeAccountEmail("alice@other.example", "example.com")).toBe("alice@example.com");
    expect(composeAccountEmail("  ", "example.com")).toBe("");
  });
});