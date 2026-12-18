// `node:child_process` with the credential-store and desktop tools refused.
//
// The product reaches the macOS keychain through a *named* import —
// `import { execFileSync } from "node:child_process"` in
// src/platform/credentials/darwin.js — and a named builtin import binds at
// instantiation, so mutating the CommonJS object in the preload is not enough.
// Resolving the specifier here is the only thing that reaches it. Verified on
// Node 26 by the sandbox self-check.
export * from "node:child_process";
export { default } from "node:child_process";

import * as real from "node:child_process";
import { state } from "./state.mjs";

export function spawn(file, ...rest) {
  state.guardBinary(file, "child_process.spawn");
  return real.spawn(file, ...rest);
}

export function spawnSync(file, ...rest) {
  state.guardBinary(file, "child_process.spawnSync");
  return real.spawnSync(file, ...rest);
}

export function exec(command, ...rest) {
  state.guardCommandLine(command, "child_process.exec");
  return real.exec(command, ...rest);
}

export function execFile(file, ...rest) {
  // The guard may answer rather than refuse — a credential read is a value, not
  // a hole — so its return value has to be passed back. It returns undefined
  // for everything it does not answer, which is the common case.
  const answer = state.guardBinary(file, "child_process.execFile", rest[0]);
  if (answer !== undefined) return answer;
  return real.execFile(file, ...rest);
}

export function execFileSync(file, ...rest) {
  const answer = state.guardBinary(file, "child_process.execFileSync", rest[0]);
  if (answer !== undefined) return answer;
  return real.execFileSync(file, ...rest);
}
