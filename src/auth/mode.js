import { lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { atomicWriteJson } from "../migration-v2/journal.js";
import { paths } from "../paths.js";

const modeFile = (data) => join(data, "mailbox-auth.json");

export function usesBrowserAuth(data = paths.data) {
  try {
    const file = modeFile(data);
    const stat = lstatSync(file);
    return stat.isFile() && stat.nlink === 1 && stat.size <= 1024 &&
      (!process.geteuid || stat.uid === process.geteuid() && !(stat.mode & 0o022)) &&
      JSON.parse(readFileSync(file, "utf8"))?.mode === "browser";
  } catch {
    return false;
  }
}

export function selectBrowserAuth(data = paths.data) {
  if (usesBrowserAuth(data)) return;
  // The mode marker lives in the user data directory, which a caller that
  // stubs session persistence never creates. Creating it here keeps the write
  // from failing on a fresh home instead of depending on call ordering.
  mkdirSync(data, { recursive: true, mode: 0o700 });
  atomicWriteJson(modeFile(data), { schema_version: 1, mode: "browser" });
}
