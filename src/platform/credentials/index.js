import * as darwin from "./darwin.js";
import * as linux from "./linux.js";
import * as win32 from "./win32.js";

export function providerFor(platform = process.platform) {
  if (platform === "darwin") return darwin;
  if (platform === "linux") return linux;
  if (platform === "win32") return win32;
  return null;
}

export { darwin, linux, win32 };
