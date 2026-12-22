#!/usr/bin/env node
/**
 * zy-mail — CWD-independent CLI entry point.
 *
 * Thin composition root: bind the headless container (non-approval ports
 * only), then dispatch to the CLI adapter. Command implementations live in
 * src/adapters/cli/commands/*; command metadata in src/cli/command-catalog.js
 * (single source of truth); result envelopes and redacted stderr diagnostics
 * in src/adapters/cli/presenter.js.
 */
import { createHeadlessContainer } from "../src/composition/headless-container.js";
import { CoremailGateway } from "../src/infrastructure/coremail/coremail-gateway.js";
import { createDesktopIpcAuthBroker } from "../src/infrastructure/desktop-ipc/auth-broker.js";
import { assertSupportedNode } from "../src/adapters/cli/preflight.js";
import { dispatchCliCommand } from "../src/adapters/cli/router.js";
import { readRuntimeStdinHandshake } from "../src/auth/runtime-handshake.js";

assertSupportedNode();

// Sidecar-owned jobs (webui-sync, sync-contacts) receive the parent's
// RuntimeStdinHandshake on stdin so they read/write the same managed encrypted
// session store as the desktop shell. A plain CLI invocation never sets this
// variable and keeps its documented plaintext session behaviour.
if (process.env.ZYMAIL_STDIN_HANDSHAKE === "1") {
  try {
    await readRuntimeStdinHandshake(process.stdin, { timeoutMs: 3000 });
  } catch {
    // Fall back to the CLI session store when the parent did not deliver one.
  }
}

// Headless container: only non-approval ports are wired. The import closure
// (enforced by scripts/check-imports.js) has no path to the ApproveDraft use
// case or src/composition/ui-container.js, and the object carries no grant
// capability — a CLI or dsh-mail caller can never grant human approval.
export const container = createHeadlessContainer({
  ports: {
    coremailGateway: new CoremailGateway(),
    authBroker: createDesktopIpcAuthBroker(),
  },
});

await dispatchCliCommand({ container });
