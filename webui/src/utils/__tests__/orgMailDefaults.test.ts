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
    expect(normalizeEmailSuffix(" @Corp.Example ")).toBe("corp.example");
    expect(normalizeEmailSuffix("corp.example")).toBe("corp.example");
  });

  it("shows only the local part when the suffix is built in", () => {
    expect(localPartOfAccount("alice@corp.example", "corp.example")).toBe("alice");
    expect(localPartOfAccount("alice", "corp.example")).toBe("alice");
    expect(localPartOfAccount("alice@other.example", "corp.example")).toBe("alice");
    expect(localPartOfAccount("", "corp.example")).toBe("");
  });

  it("composes the full account email with the fixed suffix", () => {
    expect(composeAccountEmail("alice", "corp.example")).toBe("alice@corp.example");
    expect(composeAccountEmail("Alice@CORP.example", "corp.example")).toBe("alice@corp.example");
    expect(composeAccountEmail("alice@other.example", "corp.example")).toBe("alice@corp.example");
    expect(composeAccountEmail("  ", "corp.example")).toBe("");
  });
});
