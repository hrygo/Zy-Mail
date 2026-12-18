// `node:fs` as the product sees it, with reads under the operator's real
// ~/.zymail refused.
//
// This has to be a module substitution rather than a monkey patch. The builtin
// ESM namespace rejects assignment, and the product uses named imports
// (`import { readFileSync } from "node:fs"`), which bind at instantiation — so
// patching the CommonJS object changes nothing for them. Only resolving
// `node:fs` to this file does. Verified on Node 26.
//
// `export *` re-exports the real module (the resolver lets this file's own
// import through), and an explicit local export wins over a star export, so
// the names below are the guarded ones and everything else is untouched.
export * from "node:fs";
export { default } from "node:fs";

import * as real from "node:fs";
import { state } from "./state.mjs";

export function readFileSync(path, ...rest) {
  state.guardPath(path, "fs.readFileSync");
  return real.readFileSync(path, ...rest);
}

export function readFile(path, ...rest) {
  state.guardPath(path, "fs.readFile");
  return real.readFile(path, ...rest);
}

export function openSync(path, ...rest) {
  state.guardPath(path, "fs.openSync");
  return real.openSync(path, ...rest);
}

export function open(path, ...rest) {
  state.guardPath(path, "fs.open");
  return real.open(path, ...rest);
}

export function createReadStream(path, ...rest) {
  state.guardPath(path, "fs.createReadStream");
  return real.createReadStream(path, ...rest);
}

export function readdirSync(path, ...rest) {
  state.guardPath(path, "fs.readdirSync");
  return real.readdirSync(path, ...rest);
}

export function readdir(path, ...rest) {
  state.guardPath(path, "fs.readdir");
  return real.readdir(path, ...rest);
}

export function opendirSync(path, ...rest) {
  state.guardPath(path, "fs.opendirSync");
  return real.opendirSync(path, ...rest);
}

export function realpathSync(path, ...rest) {
  state.guardPath(path, "fs.realpathSync");
  return real.realpathSync(path, ...rest);
}

export function readlinkSync(path, ...rest) {
  state.guardPath(path, "fs.readlinkSync");
  return real.readlinkSync(path, ...rest);
}

export function existsSync(path, ...rest) {
  state.guardPath(path, "fs.existsSync");
  return real.existsSync(path, ...rest);
}

export function statSync(path, ...rest) {
  state.guardPath(path, "fs.statSync");
  return real.statSync(path, ...rest);
}

export function accessSync(path, ...rest) {
  state.guardPath(path, "fs.accessSync");
  return real.accessSync(path, ...rest);
}
