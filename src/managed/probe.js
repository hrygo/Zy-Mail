import { get } from "node:https";
import { managedError } from "./lease.js";

const MAX_PROBE_BYTES = 64 * 1024;
const HTML = /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu;
const JSON_RESPONSE = /^application\/json(?:\s*;|$)/iu;

function matchesExpectedResponse(chunks, expected) {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  return value && typeof value === "object" && !Array.isArray(value) && Object.entries(expected)
    .every(([key, expectedValue]) => Object.hasOwn(value, key) && value[key] === expectedValue);
}

/** Probe the approved URL once. TLS verifies the URL hostname and trust chain. */
export async function probeCoremail({ probe, expected }, { signal, ca } = {}) {
  const legacy = expected !== undefined;
  const contentType = legacy ? JSON_RESPONSE : HTML;
  const accept = legacy ? "application/json" : "text/html, application/xhtml+xml";
  try {
    await new Promise((resolve, reject) => {
      const request = get(probe, {
        agent: false, signal, ca, rejectUnauthorized: true,
        headers: { Accept: accept, "Cache-Control": "no-cache" },
      }, response => {
        response.on("error", reject);
        if (response.statusCode >= 300 && response.statusCode < 400) {
          response.destroy();
          reject(managedError("MANAGED_PROBE_REDIRECT", "Coremail probe returned a redirect"));
          return;
        }
        if (response.statusCode !== 200 || !contentType.test(response.headers["content-type"] ?? "")) {
          response.destroy();
          reject(managedError("MANAGED_PROBE_RESPONSE", legacy
            ? "Coremail probe did not return the approved anonymous response"
            : "Coremail login page did not return HTML"));
          return;
        }
        let length = 0;
        const chunks = [];
        response.on("data", chunk => {
          length += chunk.length;
          if (!legacy) return;
          if (length > MAX_PROBE_BYTES) {
            response.destroy();
            reject(managedError("MANAGED_PROBE_RESPONSE", "Coremail probe response exceeds its size limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("end", () => {
          try {
            if (legacy ? !matchesExpectedResponse(chunks, expected) : length === 0) throw new Error();
            resolve();
          } catch {
            reject(managedError("MANAGED_PROBE_RESPONSE", legacy
              ? "Coremail probe did not match the approved response"
              : "Coremail login page returned an empty response"));
          }
        });
      });
      request.on("error", reject);
    });
  } catch (error) {
    signal?.throwIfAborted();
    if (error?.code?.startsWith("MANAGED_")) throw error;
    if (/CERT|TLS|SSL|SELF_SIGNED|ISSUER|VERIFY_LEAF/u.test(error?.code ?? "")) {
      throw managedError("MANAGED_PROBE_TLS", "Coremail probe TLS verification failed");
    }
    throw managedError("MANAGED_PROBE_UNREACHABLE", "Coremail probe could not reach the approved origin");
  }
}
