import { once } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createFixtureWorkspace, removeFixtureWorkspace, startProbeFixture } from "../helpers/coremail-managed-fixture.js";

async function serve() {
  const workspace = createFixtureWorkspace();
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  Object.assign(process.env, workspace.env);
  let fixture;
  try {
    fixture = await startProbeFixture(workspace);
    const protocol = "coremail-managed-v1";
    const materialsDir = fixture.material("materials", "1.2.3");
    process.stdout.write(JSON.stringify({
      evidence: "synthetic", protocol,
      cli_entry: fileURLToPath(new URL("../../scripts/coremail-managed.js", import.meta.url)),
      env: workspace.env,
      prepare: { protocol, materials_dir: materialsDir },
      resource_path: "/managed/resource",
    }) + "\n");
    const closed = once(process.stdin, "end", { signal: abort.signal });
    process.stdin.resume();
    await closed.catch(error => {
      if (!abort.signal.aborted) throw error;
    });
  } finally {
    process.stdin.pause();
    try {
      await fixture?.close();
      // Invalidate the fixture trust before checking the detached worker.
      rmSync(join(workspace.trustDir, "release.pem"), { force: true });
      const { useLeaseState, processGone } = await import("../../src/managed/local-store.js");
      const managed = join(workspace.dshHome, "coremail-managed-v1");
      const pid = useLeaseState(managed, {}, state => state.instance?.pid ?? state.last_exit?.pid ?? null);
      const deadline = performance.now() + 3500;
      while (!processGone(pid)) {
        if (performance.now() >= deadline) throw new Error("Fixture worker did not exit");
        await delay(50);
      }
    } finally {
      removeFixtureWorkspace(workspace.root);
    }
  }
}

try {
  if (process.argv.length !== 2) throw new Error("Unexpected arguments");
  await serve();
} catch {
  process.stderr.write("Coremail synthetic fixture failed.\n");
  process.exitCode = 1;
}
