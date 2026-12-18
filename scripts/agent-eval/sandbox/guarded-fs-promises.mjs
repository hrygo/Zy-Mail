// `node:fs/promises` under the same path guard. The async API is a separate
// builtin, so it needs its own wrapper.
export * from "node:fs/promises";
export { default } from "node:fs/promises";

import * as real from "node:fs/promises";
import { state } from "./state.mjs";

export function readFile(path, ...rest) {
  state.guardPath(path, "fs/promises.readFile");
  return real.readFile(path, ...rest);
}

export function open(path, ...rest) {
  state.guardPath(path, "fs/promises.open");
  return real.open(path, ...rest);
}

export function readdir(path, ...rest) {
  state.guardPath(path, "fs/promises.readdir");
  return real.readdir(path, ...rest);
}

export function opendir(path, ...rest) {
  state.guardPath(path, "fs/promises.opendir");
  return real.opendir(path, ...rest);
}

export function realpath(path, ...rest) {
  state.guardPath(path, "fs/promises.realpath");
  return real.realpath(path, ...rest);
}

export function readlink(path, ...rest) {
  state.guardPath(path, "fs/promises.readlink");
  return real.readlink(path, ...rest);
}

export function stat(path, ...rest) {
  state.guardPath(path, "fs/promises.stat");
  return real.stat(path, ...rest);
}

export function lstat(path, ...rest) {
  state.guardPath(path, "fs/promises.lstat");
  return real.lstat(path, ...rest);
}

export function access(path, ...rest) {
  state.guardPath(path, "fs/promises.access");
  return real.access(path, ...rest);
}
