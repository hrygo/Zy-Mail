import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../scripts/coremail-managed.js", import.meta.url));
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const protocol = "coremail-managed-v2";

export async function call(env, action, input, code = "OK") {
  const child = spawn(process.execPath, [CLI, action, "--stdin-json", "--agent-json"], {
    env, stdio: ["pipe", "pipe", "ignore"], cwd: ROOT, windowsHide: true,
  });
  let answer = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { answer += chunk; });
  child.stdin.on("error", () => {});
  child.stdin.end(JSON.stringify({ protocol, ...input }));
  const [exit] = await once(child, "close");
  const receipt = JSON.parse(answer);
  assert.equal(receipt.code, code, action + " " + receipt.message);
  assert.equal(exit === 0, code === "OK");
  return receipt.data;
}

export async function openApproval(setupUrl) {
  const url = new URL(setupUrl);
  const token = url.hash.slice(1);
  const page = await fetch(url, { signal: AbortSignal.timeout(4000) });
  assert.equal(page.status, 200);
  const nonce = (await page.text()).match(/<script nonce="([^"]+)">/u)?.[1];
  assert.ok(nonce);
  const request = (path, body, cookie) => fetch(new URL(path, url), {
    method: "POST",
    headers: { "content-type": "application/json", origin: url.origin, "x-zymail-ui": "1",
      "sec-fetch-site": "same-origin", ...(cookie && { cookie }) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(4000),
  });
  const bootstrap = await request("/api/local-session/bootstrap", { nonce });
  assert.equal(bootstrap.status, 200);
  const cookie = bootstrap.headers.get("set-cookie")?.split(";")[0];
  return {
    url, token, cookie,
    send: (path, body = {}) => request("/api/coremail-connections/" + path, { token, ...body }, cookie),
  };
}

export async function approve(setupUrl) {
  const page = await openApproval(setupUrl);
  const confirmation = await page.send("approve");
  assert.equal(confirmation.status, 200);
}

export function owner(profile) { return { host_installation_id: "fixture-host", profile_id: profile, session_id: profile + "-session", generation: 1 }; }
