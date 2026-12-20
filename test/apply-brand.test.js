import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  applyBrand,
  assertSafeBrandOutDir,
  BrandError,
  DEFAULT_OUT_DIR,
  DEFAULT_PUBLIC_CONFIG,
  DEFAULT_SCHEMA,
  isAllowedBrandOutRelativePath,
  resolveBrandConfig,
  ROOT,
} from "../scripts/apply-brand.mjs";

const ICON_NAMES = ["32x32.png", "128x128.png", "128x128@2x.png", "icon.icns", "icon.ico", "icon.png"];

function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", "utf8");
  return path;
}

function gitStatus() {
  return execFileSync("git", ["status", "--porcelain=v1", "--untracked-files=all"], {
    cwd: ROOT,
    encoding: "utf8",
  });
}

describe("scripts/apply-brand.mjs build-time brand generator", () => {
  it("generates every brand artifact from public defaults into a temp output dir", () => {
    const publicBrand = JSON.parse(readFileSync(DEFAULT_PUBLIC_CONFIG, "utf8"));
    const resolved = resolveBrandConfig();
    assert.deepEqual(resolved.brand, publicBrand);
    assert.equal(resolved.overrideApplied, false);

    withTempDir("zymail-brand-defaults-", (outDir) => {
      const receipt = applyBrand({ outDir });
      assert.equal(receipt.overrideApplied, false);
      assert.equal(receipt.manifest.source.override_applied, false);
      assert.equal(receipt.manifest.source.public, "config/brand.public.json");
      assert.equal(receipt.manifest.source.schema, "config/brand.schema.json");

      assert.deepEqual(JSON.parse(readFileSync(join(outDir, "brand.json"), "utf8")), publicBrand);

      const constants = readFileSync(join(outDir, "brand.constants.rs"), "utf8");
      assert.match(constants, /pub const DISPLAY_NAME: &str = "Zy-Mail";/);
      assert.match(constants, /pub const SHORT_NAME: &str = "Zy-Mail";/);
      assert.match(constants, /pub const DESCRIPTION: &str = "Local-first mail and workspace desktop client";/);
      assert.match(constants, /pub const PUBLISHER: &str = "Zy-Mail Contributors";/);

      const overlay = JSON.parse(readFileSync(join(outDir, "tauri.brand.conf.json"), "utf8"));
      assert.equal(overlay.productName, "Zy-Mail");
      assert.equal(overlay.app.windows.length, 1);
      assert.equal(overlay.app.windows[0].label, "main");
      assert.equal(overlay.app.windows[0].title, "Zy-Mail");
      assert.equal(overlay.app.windows[0].width, 1280);
      assert.equal(overlay.bundle.publisher, "Zy-Mail Contributors");
      assert.equal(overlay.bundle.shortDescription, publicBrand.description);
      assert.equal(overlay.bundle.icon, undefined);

      const define = JSON.parse(readFileSync(join(outDir, "vite.define.json"), "utf8"));
      assert.equal(JSON.parse(define.__ZYMAIL_BRAND_DISPLAY_NAME__), "Zy-Mail");
      assert.equal(JSON.parse(define.__ZYMAIL_BRAND_SHORT_NAME__), "Zy-Mail");
      assert.equal(JSON.parse(define.__ZYMAIL_BRAND_DESCRIPTION__), publicBrand.description);
      assert.equal(JSON.parse(define.__ZYMAIL_BRAND_PUBLISHER__), publicBrand.publisher);

      const defaultLocale = JSON.parse(readFileSync(resolve(ROOT, "packages/dsh-mail/locale/zh.json"), "utf8"));
      const stagedLocale = JSON.parse(readFileSync(join(outDir, "plugin/locale/zh.json"), "utf8"));
      assert.deepEqual(stagedLocale, defaultLocale);
      assert.equal(existsSync(join(outDir, "plugin/brand.json")), true);

      assert.equal(receipt.manifest.icons.mode, "default");
      assert.deepEqual(receipt.manifest.icons.files, []);
      assert.equal(receipt.manifest.outputs.length, 7);
      for (const entry of receipt.manifest.outputs) {
        const absolute = resolve(outDir, entry.path);
        assert.equal(absolute.startsWith(resolve(outDir) + "/"), true, entry.path + " must stay inside outDir");
        assert.equal(existsSync(absolute), true, entry.path + " must exist");
      }
      assert.equal(existsSync(join(outDir, "manifest.json")), true);
    });
  });

  it("merges a valid external override over public defaults and brands every surface", () => {
    withTempDir("zymail-brand-override-", (dir) => {
      const overridePath = writeJson(join(dir, "override.json"), {
        displayName: "Acme Mail",
        shortName: "Acme",
        publisher: "Acme Corp",
        iconSet: "acme-dark",
      });
      const iconsDir = join(dir, "icons-src");
      mkdirSync(iconsDir);
      for (const name of ICON_NAMES) writeFileSync(join(iconsDir, name), "icon-bytes:" + name);
      const outDir = join(dir, "out");

      const receipt = applyBrand({ outDir, overridePath, iconSource: iconsDir });
      assert.equal(receipt.overrideApplied, true);
      assert.equal(receipt.manifest.source.override_applied, true);

      const brand = JSON.parse(readFileSync(join(outDir, "brand.json"), "utf8"));
      assert.equal(brand.displayName, "Acme Mail");
      assert.equal(brand.shortName, "Acme");
      assert.equal(brand.publisher, "Acme Corp");
      assert.equal(brand.description, "Local-first mail and workspace desktop client");
      assert.equal(brand.iconSet, "acme-dark");

      const constants = readFileSync(join(outDir, "brand.constants.rs"), "utf8");
      assert.match(constants, /pub const DISPLAY_NAME: &str = "Acme Mail";/);
      assert.match(constants, /pub const SHORT_NAME: &str = "Acme";/);
      assert.match(constants, /pub const PUBLISHER: &str = "Acme Corp";/);

      const overlay = JSON.parse(readFileSync(join(outDir, "tauri.brand.conf.json"), "utf8"));
      assert.equal(overlay.productName, "Acme Mail");
      assert.equal(overlay.app.windows[0].title, "Acme Mail");
      assert.equal(overlay.bundle.publisher, "Acme Corp");
      assert.deepEqual(
        overlay.bundle.icon.map((entry) => entry.replace(outDir, "").replaceAll("\\", "/")),
        ICON_NAMES.map((name) => "/icons/" + name),
      );
      for (const name of ICON_NAMES) {
        assert.equal(readFileSync(join(outDir, "icons", name), "utf8"), "icon-bytes:" + name);
      }
      assert.equal(receipt.manifest.icons.mode, "branded");
      assert.equal(receipt.manifest.icons.icon_set, "acme-dark");

      const define = JSON.parse(readFileSync(join(outDir, "vite.define.json"), "utf8"));
      assert.equal(JSON.parse(define.__ZYMAIL_BRAND_DISPLAY_NAME__), "Acme Mail");
      assert.equal(JSON.parse(define.__ZYMAIL_BRAND_SHORT_NAME__), "Acme");

      const stagedZh = JSON.parse(readFileSync(join(outDir, "plugin/locale/zh.json"), "utf8"));
      const serialized = JSON.stringify(stagedZh);
      assert.equal(serialized.includes("Zy-Mail"), false, "plugin display text must be rebranded");
      assert.equal(serialized.includes("Acme Mail 邮件集成"), true);
      assert.equal(serialized.includes("zy-mail"), true, "technical CLI identifier must remain unchanged");
      const stagedEn = JSON.parse(readFileSync(join(outDir, "plugin/locale/en.json"), "utf8"));
      assert.equal(JSON.stringify(stagedEn).includes("Zy-Mail"), false);
      assert.equal(JSON.stringify(stagedEn).includes("Acme Mail mail integration"), true);
    });
  });

  it("fails closed on unknown or invalid override/public fields and writes nothing", () => {
    withTempDir("zymail-brand-invalid-", (dir) => {
      const cases = [
        ["unknown field", { displayName: "Acme", unknownField: "nope" }],
        ["wrong type", { displayName: 42 }],
        ["too long", { displayName: "x".repeat(65) }],
        ["schema version", { schema_version: 2 }],
        ["unsafe icon set", { iconSet: "../escape" }],
        ["padded name", { displayName: " Acme " }],
        ["empty name", { displayName: "" }],
      ];
      cases.forEach(([label, override], index) => {
        const overridePath = writeJson(join(dir, "override-" + index + ".json"), override);
        const outDir = join(dir, "out-" + index);
        assert.throws(
          () => applyBrand({ outDir, overridePath }),
          (error) => error instanceof BrandError && error.code === "BRAND_OVERRIDE_INVALID",
          label + " must be rejected",
        );
        assert.equal(existsSync(outDir), false, label + " must not create outputs");
      });

      const brokenJson = join(dir, "broken.json");
      writeFileSync(brokenJson, "{ not json", "utf8");
      assert.throws(
        () => applyBrand({ outDir: join(dir, "out-json"), overridePath: brokenJson }),
        (error) => error instanceof BrandError && error.code === "BRAND_OVERRIDE_INVALID",
      );

      const arrayOverride = writeJson(join(dir, "array.json"), []);
      assert.throws(
        () => applyBrand({ outDir: join(dir, "out-array"), overridePath: arrayOverride }),
        (error) => error instanceof BrandError && error.code === "BRAND_OVERRIDE_INVALID",
      );

      const publicWithUnknown = JSON.parse(readFileSync(DEFAULT_PUBLIC_CONFIG, "utf8"));
      publicWithUnknown.unexpected = true;
      const badPublic = writeJson(join(dir, "bad-public.json"), publicWithUnknown);
      assert.throws(
        () => resolveBrandConfig({ publicPath: badPublic }),
        (error) => error instanceof BrandError && error.code === "BRAND_PUBLIC_INVALID",
      );

      const schema = JSON.parse(readFileSync(DEFAULT_SCHEMA, "utf8"));
      schema.properties.displayName.format = "unsupported-keyword";
      const badSchema = writeJson(join(dir, "bad-schema.json"), schema);
      assert.throws(
        () => resolveBrandConfig({ schemaPath: badSchema }),
        (error) => error instanceof BrandError && error.code === "BRAND_SCHEMA_UNSUPPORTED",
      );

      const missingIcons = writeJson(join(dir, "icons-override.json"), { displayName: "Acme", iconSet: "acme" });
      assert.throws(
        () => applyBrand({ outDir: join(dir, "out-icons"), overridePath: missingIcons }),
        (error) => error instanceof BrandError && error.code === "BRAND_ICONS_UNAVAILABLE",
      );
      assert.equal(existsSync(join(dir, "out-icons")), false);
    });
  });

  it("never writes tracked files: default output stays gitignored and source paths are rejected", () => {
    const before = gitStatus();
    const receipt = applyBrand({ outDir: DEFAULT_OUT_DIR });
    const after = gitStatus();
    assert.equal(after, before, "generating brand outputs must not change git-tracked or untracked repo state");
    assert.equal(receipt.outDir, resolve(DEFAULT_OUT_DIR));
    for (const entry of receipt.manifest.outputs) {
      assert.equal(resolve(receipt.outDir, entry.path).startsWith(resolve(DEFAULT_OUT_DIR) + "/"), true);
    }

    assert.doesNotThrow(() => assertSafeBrandOutDir(DEFAULT_OUT_DIR));
    for (const unsafe of [
      join(ROOT, "webui", "src", "brand-out"),
      join(ROOT, "desktop", "src-tauri", "src"),
      join(ROOT, "config"),
      join(ROOT, "desktop", ".cache"),
      ROOT,
    ]) {
      assert.throws(
        () => assertSafeBrandOutDir(unsafe),
        (error) => error instanceof BrandError && error.code === "BRAND_OUT_UNSAFE",
        unsafe + " must be rejected",
      );
    }
    assert.equal(existsSync(join(ROOT, "webui", "src", "brand-out")), false);
  });

  it("rejects a symlink inside an allowed build root that escapes into tracked source", () => {
    withTempDir("zymail-brand-symlink-", (dir) => {
      const fakeRoot = join(dir, "repo");
      mkdirSync(join(fakeRoot, "webui", "src"), { recursive: true });
      mkdirSync(join(fakeRoot, "desktop", ".cache", "brand"), { recursive: true });
      symlinkSync(join(fakeRoot, "webui", "src"), join(fakeRoot, "desktop", ".cache", "brand", "escape"));
      const options = { rootDir: fakeRoot, tempRoot: join(dir, "not-the-os-temp-root") };
      assert.throws(
        () => assertSafeBrandOutDir(join(fakeRoot, "desktop", ".cache", "brand", "escape"), options),
        (error) => error instanceof BrandError && error.code === "BRAND_OUT_UNSAFE",
      );
      assert.doesNotThrow(() => assertSafeBrandOutDir(join(fakeRoot, "desktop", ".cache", "brand", "ok"), options));
    });
  });

  it("accepts Windows-separated relative paths for the gitignored brand out roots", () => {
    assert.equal(isAllowedBrandOutRelativePath("desktop\\.cache\\brand"), true);
    assert.equal(isAllowedBrandOutRelativePath("desktop/src-tauri/target/brand/icons"), true);
    assert.equal(isAllowedBrandOutRelativePath("desktop\\..\\webui\\src"), false);
    assert.equal(isAllowedBrandOutRelativePath("desktop/src-tauri/src"), false);
  });

  it("CLI exits non-zero with a structured code on invalid input", () => {
    withTempDir("zymail-brand-cli-", (dir) => {
      const badOverride = writeJson(join(dir, "override.json"), { displayName: 12 });
      const outDir = join(dir, "out");
      const result = spawnSync(
        process.execPath,
        ["scripts/apply-brand.mjs", "--out", outDir, "--override", badOverride],
        { cwd: ROOT, encoding: "utf8" },
      );
      assert.equal(result.status, 1);
      const payload = JSON.parse(result.stderr.trim().split("\n").pop());
      assert.equal(payload.ok, false);
      assert.equal(payload.code, "BRAND_OVERRIDE_INVALID");
      assert.equal(existsSync(outDir), false);

      const help = spawnSync(process.execPath, ["scripts/apply-brand.mjs", "--help"], { cwd: ROOT, encoding: "utf8" });
      assert.equal(help.status, 0);
      assert.match(help.stdout, /--override/);
    });
  });
});
