import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import net from "node:net";
import { stageDesktopSidecar } from "../scripts/stage-desktop-sidecar.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function allocatePort() {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => res(port));
    });
    srv.on("error", rej);
  });
}

describe("Standalone desktop staged Sidecar E2E boot", () => {
  it("boots staged zero-Playwright Node Sidecar with RuntimeStdinHandshake and serves standalone-desktop surface", async () => {
    const stageDir = mkdtempSync(join(tmpdir(), "zymail-desktop-sidecar-e2e-stage-"));
    const dataDir = mkdtempSync(join(tmpdir(), "zymail-desktop-sidecar-e2e-data-"));
    let child = null;
    try {
      const manifest = stageDesktopSidecar({
        rootDir: ROOT,
        outDir: stageDir,
        assertBudget: true,
        bundleNode: true,
      });
      const nodeBin = join(stageDir, manifest.bundledNode.fileName);
      const entryScript = join(stageDir, "bin", "zy-mail.js");
      const port = await allocatePort();
      const localApiToken = "a".repeat(64);
      const handshake = {
        shellId: "coremail-standalone",
        canonicalAccountEmail: "alice@example.com",
        authBroker: {
          transport: process.platform === "win32" ? "named-pipe" : "uds",
          socketPath: join(dataDir, "broker.sock"),
          brokerToken: "b".repeat(64),
        },
        sessionImportToken: "c".repeat(64),
        localApiToken,
        sessionKey: Buffer.alloc(32, 7).toString("base64"),
      };

      child = spawn(
        nodeBin,
        ["--use-system-ca", entryScript, "webui", "--stdin-handshake", "--no-open", "--port", String(port)],
        {
          cwd: stageDir,
          env: {
            ...process.env,
            ZYMAIL_DISABLE_PLAYWRIGHT: "1",
            COREMAIL_LOCAL_DIR: dataDir,
          },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );

      let stderr = "";
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });

      child.stdin.write(JSON.stringify(handshake) + "\n");
      child.stdin.end();

      const base = ["http", `127.0.0.1:${port}`].join("://");
      let healthOk = false;
      for (let i = 0; i < 40; i += 1) {
        if (child.exitCode !== null) break;
        try {
          const res = await fetch(`${base}/api/health`, {
            headers: { "x-coremail-local-token": localApiToken },
          });
          if (res.ok) {
            healthOk = true;
            break;
          }
        } catch {
          // retry until ready
        }
        await new Promise((r) => setTimeout(r, 250));
      }
      assert.equal(healthOk, true, `Sidecar failed to reach /api/health. stderr=${stderr}`);

      const denied = await fetch(`${base}/api/emails`);
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).code, "INVALID_LOCAL_TOKEN");

      // The Tauri main window navigates through this bootstrap entry: the
      // ephemeral handshake token becomes a host-only HttpOnly cookie and the
      // WebView lands on the desktop embed layout without keeping the token in
      // its URL.
      const bootstrapRes = await fetch(`${base}/__zymail/desktop-bootstrap?token=${localApiToken}`, {
        redirect: "manual",
      });
      assert.equal(bootstrapRes.status, 303);
      assert.equal(bootstrapRes.headers.get("location"), "/?embed=desktop");
      assert.equal(bootstrapRes.headers.get("cache-control"), "no-store");
      assert.equal(bootstrapRes.headers.get("referrer-policy"), "no-referrer");
      const desktopSetCookie = bootstrapRes.headers.get("set-cookie") || "";
      assert.match(desktopSetCookie, /^zymail_desktop_token=[^;]+; HttpOnly; SameSite=Lax; Path=\//);
      const desktopCookie = desktopSetCookie.split(";", 1)[0];

      const emailsRes = await fetch(`${base}/api/emails`, {
        headers: { cookie: desktopCookie },
      });
      assert.equal(emailsRes.status, 200);

      // Sandboxed Chromium iframes drop SameSite=Strict cookies on media
      // subresources; the loopback Host check still admits these reads.
      const mediaRes = await fetch(`${base}/api/proxy/image`);
      assert.equal(mediaRes.status, 400);
      assert.equal((await mediaRes.json()).code, "MISSING_URL");

      const surfRes = await fetch(`${base}/api/runtime/surface`, {
        headers: { "x-coremail-local-token": localApiToken },
      });
      assert.equal(surfRes.status, 200);
      const surf = await surfRes.json();
      assert.equal(surf.surface, "standalone-desktop");
      assert.equal(surf.holder, "coremail-standalone");
      assert.equal(surf.playwrightDisabled, true);
      assert.equal(surf.desktopCapabilities?.tray, true);
    } finally {
      if (child && child.exitCode === null) {
        child.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 300));
      }
      rmSync(stageDir, { recursive: true, force: true });
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
