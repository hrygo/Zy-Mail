/**
 * The maintenance grant a human issues before an Agent writes knowledge.
 *
 * A CLI or MCP write is not the user's own edit, and it is not a daily capture
 * either: it is a one-command authorisation the user grants in the protected
 * WebUI (see `src/webui/routes/workspace.js`). Tests that model "an Agent
 * maintains knowledge" therefore have to mint that grant from the human side
 * rather than claim a capture mode the caller cannot prove.
 *
 * The grant is bound to the exact command (minus its own reference) and to the
 * target principal, so it has to be issued after the command is built and used
 * with the same `request_id`.
 */
import { join } from "node:path";

import { issueMaintenanceGrant } from "../../src/knowledge/maintenance-grants.js";
import { createLocalKnowledgePrincipal } from "../../src/knowledge/policy.js";
import { createRuntimeSigner } from "../../src/knowledge/runtime.js";

/**
 * The signer an MCP runtime already uses.
 *
 * `createMcpRuntime` resolves paths from the process environment, so its
 * knowledge service verifies grants with the ambient installation key even when
 * the database is a test fixture. A grant for that path has to be signed with
 * that same key; passing a `home` here would sign with a key nobody checks.
 */
export function ambientSigner() {
  return createRuntimeSigner();
}

export function signerFor(home) {
  return createRuntimeSigner({
    keyPath: join(home, "data", "workspace", "cache", "knowledge-signing-key"),
    allowKeyCreation: true,
  });
}

export function withMaintenanceGrant({ home, command, principalId = "local_cli", minutes = 10, signer = null }) {
  // The grant covers the command as it will be sent, minus the reference
  // itself. `explicit_agent` is the mode a maintenance write declares and the
  // published schema narrows the branch by it, so it is part of the command
  // that gets hashed rather than something added afterwards.
  const declared = {
    ...command,
    capture_context: { mode: "explicit_agent", ...(command.capture_context ?? {}) },
  };
  const grant = issueMaintenanceGrant({
    humanPrincipal: createLocalKnowledgePrincipal({ session: { authenticated: true } }),
    targetPrincipalId: principalId,
    command: declared,
    scopeId: declared.scope_id,
    expiresAt: new Date(Date.now() + minutes * 60 * 1000).toISOString(),
    signer: signer ?? signerFor(home),
  });
  return {
    ...declared,
    capture_context: { ...declared.capture_context, maintenance_grant_ref: grant },
  };
}
