import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { scanSensitiveContent } from "../src/release/sensitive-scan.js";
import { loadDeniedNames, NAME_LIST_ENV } from "../scripts/sensitive-name-list.js";

test("sensitive scanner allows reserved fixture domains", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-safe-"));
  writeFileSync(join(root, "fixture.md"), "To: user-a@example.invalid\nMessage-ID: <fixture@example.test>\n");

  assert.deepEqual(scanSensitiveContent(root), []);
});

test("sensitive scanner prunes dependency trees embedded below the root", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-nested-"));
  const dependency = join(root, "packages", "plugin", "bootstrap", "node_modules", "left-pad");
  mkdirSync(dependency, { recursive: true });
  // A third-party manifest carries its author's address; it is dependency
  // content, not project content, and must not fail a release gate.
  writeFileSync(join(dependency, "package.json"), JSON.stringify({ author: ["owner", "@", "vendor.example"].join("") }));
  writeFileSync(join(root, "packages", "plugin", "README.md"), "no findings here\n");

  assert.deepEqual(scanSensitiveContent(root), []);

  // The same text in project-controlled source is still reported.
  writeFileSync(join(root, "packages", "plugin", "notes.md"), ["owner", "@", "vendor.example"].join("") + "\n");
  assert.deepEqual(scanSensitiveContent(root), [{ file: "packages/plugin/notes.md", rule: "external-email" }]);
  rmSync(root, { recursive: true, force: true });
});

test("sensitive scanner reports high-confidence findings without returning raw content", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-unsafe-"));
  const raw = [
    "Contact " + ["owner", "@", "corp.internal"].join(""),
    ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
    "secret",
  ].join("\n") + "\n";
  writeFileSync(join(root, "leak.txt"), raw);

  const findings = scanSensitiveContent(root);

  assert.deepEqual(findings.map(({ file, rule }) => ({ file, rule })), [
    { file: "leak.txt", rule: "external-email" },
    { file: "leak.txt", rule: "private-key" },
  ]);
  assert.doesNotMatch(JSON.stringify(findings), /owner@corp\.internal|PRIVATE KEY|secret/);
  assert.equal(readFileSync(join(root, "leak.txt"), "utf8"), raw);
});

test("sensitive scanner reports organization identifiers without returning matched text", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-org-"));
  const file = join(root, "notes.md");
  const organizationName = ["Zy", "bank"].join("");
  const mailboxLabel = ["\u4e2d\u539f", "\u90ae\u7bb1"].join("");
  const legacyPlatform = ["he", "luo"].join("");
  writeFileSync(file, `internal ${organizationName}, ${mailboxLabel}, and ${legacyPlatform} references\n`);
  const findings = scanSensitiveContent(root, { ignoredPrefixes: [] });
  assert.deepEqual(findings, [
    { file: "notes.md", rule: "organization-identifier" },
  ]);
  assert.doesNotMatch(JSON.stringify(findings), /organization-name|mailbox-label/);
  rmSync(root, { recursive: true, force: true });
});

test("sensitive scanner allows the public product brand name", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-brand-"));
  writeFileSync(join(root, "brand.md"), "# 小原 Mail\n\n使用 `zy-mail` CLI 管理本地邮件。\n");

  assert.deepEqual(scanSensitiveContent(root, { ignoredPrefixes: [] }), []);
  rmSync(root, { recursive: true, force: true });
});

test("sensitive scanner reports private network addresses without returning matched text", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-private-network-"));
  const address = ["10", "0", "0", "5"].join(".");
  writeFileSync(join(root, "notes.md"), `internal host ${address}\n`);

  const findings = scanSensitiveContent(root);
  assert.deepEqual(findings, [
    { file: "notes.md", rule: "private-network-address" },
  ]);
  assert.doesNotMatch(JSON.stringify(findings), new RegExp(address.replace(/\./gu, "\\.")));
  rmSync(root, { recursive: true, force: true });
});

test("tracked-file scanning reports unreviewed binary artifacts", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-binary-"));
  const reviewedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]);
  writeFileSync(join(root, "reviewed.png"), reviewedBytes);
  writeFileSync(join(root, "unreviewed.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00]));
  writeFileSync(join(root, "changed.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01]));

  const findings = scanSensitiveContent(root, {
    filePaths: ["reviewed.png", "unreviewed.png", "changed.png"],
    binaryAllowlist: {
      "reviewed.png": createHash("sha256").update(reviewedBytes).digest("hex"),
      "changed.png": "0".repeat(64),
    },
    rejectUnreviewedBinaries: true,
  });

  assert.deepEqual(findings, [
    { file: "changed.png", rule: "unreviewed-binary" },
    { file: "unreviewed.png", rule: "unreviewed-binary" },
  ]);
  rmSync(root, { recursive: true, force: true });
});

test("tracked-file scanning inspects symbolic-link metadata without following it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-symlink-"));
  const target = ["person", "@", "corp", ".", "local"].join("");
  try {
    symlinkSync(target, join(root, "tracked-link"));
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    if (["EACCES", "EPERM"].includes(error?.code)) return t.skip("symbolic links are unavailable on this platform");
    throw error;
  }

  const findings = scanSensitiveContent(root, { filePaths: ["tracked-link"] });
  assert.deepEqual(findings, [{ file: "tracked-link", rule: "external-email" }]);
  rmSync(root, { recursive: true, force: true });
});

test("a replacement character is reported, and only the reviewed exemption is silent", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-replacement-"));
  mkdirSync(join(root, "test"), { recursive: true });
  writeFileSync(join(root, "notes.md"), "value: " + "\uFFFD" + "\n");
  writeFileSync(join(root, "test/email-template-profile.test.js"), "// " + "\uFFFD" + "\n");

  assert.deepEqual(scanSensitiveContent(root, { ignoredPrefixes: [] }), [
    { file: "notes.md", rule: "replacement-character" },
  ]);
  // The one allowlisted path asserts that a template store round-trips a
  // literal U+FFFD, so the rule has to stay silent for that path only.
  assert.deepEqual(
    scanSensitiveContent(root, {
      filePaths: ["notes.md", "test/email-template-profile.test.js"],
    }),
    [
      { file: "notes.md", rule: "replacement-character" },
    ],
  );
  assert.deepEqual(
    scanSensitiveContent(root, { filePaths: ["test/email-template-profile.test.js"] }),
    [],
  );
  rmSync(root, { recursive: true, force: true });
});

test("a denied name is reported by its position in the list, never by its text", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-denied-"));
  const denied = ["Some Colleague", "Another Colleague"];
  writeFileSync(join(root, "notes.md"), "owner is Another Colleague here\n");

  assert.deepEqual(scanSensitiveContent(root, { ignoredPrefixes: [], deniedNames: denied }), [
    // The entry number, so an operator can find the line to fix. The name
    // itself would travel into every issue and log the finding is pasted into,
    // which is the opposite of what the list is for.
    { file: "notes.md", rule: "denied-name", list_entry: 2 },
  ]);
  assert.doesNotMatch(JSON.stringify(scanSensitiveContent(root, { ignoredPrefixes: [], deniedNames: denied })), /Another Colleague/);
  rmSync(root, { recursive: true, force: true });
});

test("the denied-name rule stays inert until a list is supplied", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-denied-empty-"));
  writeFileSync(join(root, "notes.md"), "a perfectly ordinary sentence\n");

  assert.deepEqual(scanSensitiveContent(root, { ignoredPrefixes: [] }), []);
  assert.deepEqual(scanSensitiveContent(root, { ignoredPrefixes: [], deniedNames: [] }), []);
  rmSync(root, { recursive: true, force: true });
});

test("the name list is read from outside the tree and refuses a path inside it", () => {
  const root = mkdtempSync(join(tmpdir(), "zymail-sensitive-names-"));
  const repositoryRoot = join(root, "repo");
  mkdirSync(repositoryRoot, { recursive: true });
  const outside = join(root, "outside.list");
  writeFileSync(outside, "# comment\n\nFirst Name\n  Second Name  \nFirst Name\n");

  assert.deepEqual(loadDeniedNames(repositoryRoot, { [NAME_LIST_ENV]: outside }), ["First Name", "Second Name"]);
  assert.deepEqual(loadDeniedNames(repositoryRoot, {}), []);
  // A list inside the repository is a copy of the names it exists to keep out
  // of the repository, and refusing beats reading it.
  assert.throws(
    () => loadDeniedNames(repositoryRoot, { [NAME_LIST_ENV]: join(repositoryRoot, "inside.list") }),
    /points inside the repository/,
  );
  assert.throws(
    () => loadDeniedNames(repositoryRoot, { [NAME_LIST_ENV]: join(root, "missing.list") }),
    /does not exist/,
  );
  rmSync(root, { recursive: true, force: true });
});
