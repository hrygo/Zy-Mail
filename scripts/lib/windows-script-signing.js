import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute } from "node:path";

const SIGNATURE_BLOCK = /\n# SIG # Begin signature block\n(?:# [A-Za-z0-9+/=]+\n)+# SIG # End signature block\n?$/u;

export function resolveWindowsScriptSigner(executable) {
  if (executable === undefined) return undefined;
  if (!isAbsolute(executable)) throw new Error("WINDOWS_SCRIPT_SIGNING_FAILED: expected an absolute signing adapter path");
  const signer = realpathSync(executable);
  if (!lstatSync(signer).isFile()) throw new Error("WINDOWS_SCRIPT_SIGNING_FAILED: signing adapter must be an executable file");
  return (file) => {
    const result = spawnSync(signer, [file], { cwd: dirname(file), stdio: "ignore", timeout: 120_000, windowsHide: true });
    if (result.status !== 0) throw new Error(`WINDOWS_SCRIPT_SIGNING_FAILED: adapter failed for ${basename(file)}`);
  };
}

function scriptText(bytes) {
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : "utf-8";
  return new TextDecoder(encoding, { fatal: true }).decode(bytes).replace(/\r\n?/gu, "\n");
}

/** PowerShell verifies Authenticode trust. At build time bind the signer output
 * to the staged script before any archive manifest or launcher receipt is made. */
export function signStagedWindowsScript(file, sign) {
  const original = scriptText(readFileSync(file));
  sign(file);
  if (!lstatSync(file).isFile()) throw new Error(`WINDOWS_SCRIPT_SIGNING_FAILED: invalid output for ${basename(file)}`);
  const bytes = readFileSync(file);
  const signed = scriptText(bytes);
  const signature = SIGNATURE_BLOCK.exec(signed);
  if (!signature || signed.slice(0, signature.index).replace(/\n+$/u, "") !== original.replace(/\n+$/u, "")) {
    throw new Error(`WINDOWS_SCRIPT_SIGNING_FAILED: signature missing or script changed for ${basename(file)}`);
  }
  return bytes;
}
