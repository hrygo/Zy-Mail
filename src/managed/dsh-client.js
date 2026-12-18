import { join } from "node:path";
import { hash, managedError } from "./lease.js";
import { matches, SHA256 } from "./protocol.js";
import { readManagedFile } from "./local-store.js";

export function renderManagedDshClient({ runtimeRoot, mountId, clientSha256 }) {
  const bytes = readManagedFile(join(runtimeRoot, "packages", "dsh-mail", "client.js"), 1024 * 1024);
  if (!matches(/^[a-f0-9]{48}$/u, mountId) || !matches(SHA256, clientSha256) || hash(bytes) !== clientSha256) {
    throw managedError("MANAGED_INSTALL_CHANGED", "The Coremail DSH client does not match the signed runtime");
  }
  const original = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  return `(() => {
  const request = globalThis.fetch.bind(globalThis);
  const fetch = (path, options = {}) => {
    const method = String(options.method ?? "GET").toUpperCase();
    if (typeof path !== "string" || !/^\\/api\\/dsh-mail\\/email(?:\\?[^#]*)?$/.test(path) || method !== "GET") {
      return Promise.resolve(new Response(null, { status: 405 }));
    }
    const headers = new Headers(options.headers);
    headers.set("x-dsh-mail-mount", ${JSON.stringify(mountId)});
    return request(path, { ...options, headers, credentials: "same-origin", redirect: "error", cache: "no-store" });
  };
${original}
})();\n`;
}
