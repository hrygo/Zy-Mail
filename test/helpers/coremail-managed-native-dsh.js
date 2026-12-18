import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

const DSH_VERSION = "0.2.2-rc.5";

export function nativeDshFixture(executable, workspace) {
  assert.ok(isAbsolute(executable), "Use an absolute path for COREMAIL_DSH_EXECUTABLE");
  const { env: isolated, root } = workspace;
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LANG: process.env.LANG,
    ...isolated, TMPDIR: root, TEMP: root, TMP: root,
  };
  const version = spawnSync(executable, ["--version"], { cwd: root, env, encoding: "utf8", timeout: 5000 });
  assert.equal(version.status, 0, "DSH version command");
  assert.equal(version.stdout.trim(), DSH_VERSION);
  const patch = join(root, "native-dsh.yml");
  copyFileSync(new URL("../fixtures/coremail-managed-native-dsh.mjs", import.meta.url), join(root, "native-dsh.mjs"));
  writeFileSync(patch, "- insert:\n    - { id: coremail-managed-native-fixture, name: ./native-dsh.mjs, config: {} }\n");

  return profile => {
    const cwd = join(root, "workspace-" + profile);
    mkdirSync(cwd, { mode: 0o700 });
    const args = ["--profile", profile, ...(profile === "web" ? [] : ["--from-default-profile", "web"]),
      "--patch", patch, "--host", "127.0.0.1", "--port", "0", "--no-open"];
    const child = spawn(executable, args, { cwd, env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    const listening = Promise.withResolvers();
    const ended = Promise.withResolvers();
    let pending;
    let connection;
    const unavailable = () => pending?.reject(new Error(profile + " DSH fixture exited"));
    child.on("error", unavailable);
    child.stdin.on("error", unavailable);
    child.once("close", () => {
      unavailable();
      ended.resolve();
    });
    lines.on("line", line => {
      const url = /^dsh web: (http:\/\/127\.0\.0\.1:\d+\/\?token=\S+)$/u.exec(line)?.[1];
      if (url) listening.resolve(url);
      const prefix = "COREMAIL_FIXTURE ";
      if (pending && line.startsWith(prefix)) {
        const reply = JSON.parse(line.slice(prefix.length));
        if (reply.step === pending.step) pending.resolve(reply);
      }
    });
    const stop = async () => {
      child.stdin.end();
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      try { await ended.promise; } finally { clearTimeout(timer); lines.close(); }
    };
    const exchange = async (step, input) => {
      assert.equal(pending, undefined);
      assert.equal(child.stdin.destroyed, false, profile + " DSH fixture is unavailable");
      pending = { step, ...Promise.withResolvers() };
      const signal = AbortSignal.timeout(15_000);
      const timeout = () => pending?.reject(new Error(profile + " DSH fixture timed out at " + step));
      signal.addEventListener("abort", timeout);
      try {
        child.stdin.write(JSON.stringify({ step, input }) + "\n");
        const reply = await pending.promise;
        assert.equal(reply.error, undefined, profile + " DSH fixture " + step + " (" + reply.error + ")");
        return reply.value;
      } finally {
        signal.removeEventListener("abort", timeout);
        pending = undefined;
      }
    };
    const connect = () => connection ??= (async () => {
      const start = await Promise.race([
        listening.promise, ended.promise.then(() => undefined), new Promise(resolve => {
          AbortSignal.timeout(10_000).addEventListener("abort", () => resolve(undefined));
        }),
      ]);
      assert.ok(start, profile + " DSH did not start its loopback Web Host");
      const response = await fetch(start, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      assert.equal(response.status, 303);
      const session = response.headers.getSetCookie()[0]?.split(";")[0];
      assert.ok(session, "DSH connection cookie was not issued");
      return { origin: new URL(start).origin, session };
    })();
    const request = async (path, headers) => {
      const { origin, session } = await connect();
      return fetch(new URL(path, origin), { signal: AbortSignal.timeout(5000),
        headers: headers === null ? {} : { cookie: session, ...headers } });
    };
    return { connect, exchange, request, stop };
  };
}

export async function nativeDshClient(browser, host) {
  const { origin, session } = await host.connect();
  const separator = session.indexOf("=");
  const context = await browser.newContext();
  await context.addCookies([{ url: origin, name: session.slice(0, separator), value: session.slice(separator + 1) }]);
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.addInitScript(() => {
    let target;
    Object.defineProperty(window, "__ModuleLoader__", {
      configurable: true,
      get: () => target,
      set(loader) {
        target = loader;
        const create = loader.create;
        loader.create = function (...args) {
          window.coremailFixtureLoader = create.apply(this, args);
          return window.coremailFixtureLoader;
        };
      },
    });
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => typeof window.coremailFixtureLoader?.import === "function");
  return {
    async load(path) {
      await page.evaluate(() => window.coremailFixtureLoader.invalidate("dsh-coremail"));
      await page.addScriptTag({ url: new URL(path, origin).href });
      return page.evaluate(async () => {
        const module = await window.coremailFixtureLoader.import("dsh-coremail");
        const clients = window.coremailFixtureClients ??= [];
        return clients.push(module.__test) - 1;
      });
    },
    async use(index, query) {
      const [response] = await Promise.all([
        page.waitForResponse(result => new URL(result.url()).pathname === "/api/dsh-mail/email"),
        page.evaluate(({ index, query }) => {
          const client = window.coremailFixtureClients[index];
          return query ? client.searchMails(query) : client.fetchState({ fresh: true });
        }, { index, query }),
      ]);
      return { status: response.status(), body: await response.json() };
    },
  };
}
