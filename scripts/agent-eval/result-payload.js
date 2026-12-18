/**
 * Receipt payload accounting.
 *
 * A run's cost depends on what each receipt carries, not only on how many calls
 * it made. The CLI writes one JSON document per call to stdout, so the figure
 * this module reports is the size of that document — measured from a real
 * envelope built by the product's own result builder rather than from a
 * reconstruction of it.
 */
import { createAgentResult } from "../../src/cli/agent-result.js";

function bytes(text) {
  return Buffer.byteLength(text, "utf8");
}

/**
 * Measure one real envelope.
 *
 * The whole document is the payload: the CLI has no second rendering of the
 * same receipt, so there is nothing to subtract and nothing to duplicate.
 */
export function measureResultPayload(envelope) {
  const wire = JSON.stringify(envelope);
  return {
    bytes: bytes(wire),
    is_error: envelope?.status === "failed",
  };
}

/**
 * The same measurement over the receipts a run actually produced. Reported per
 * call so one oversized result cannot hide inside a mean, and summed so a run
 * that made ten calls is not scored as if it made one.
 */
export function summariseRunResultPayloads(envelopes) {
  const perCall = envelopes.map((envelope) => ({
    code: envelope?.code ?? null,
    ...measureResultPayload(envelope),
  }));
  return {
    status: "measured",
    calls: perCall.length,
    total_bytes: perCall.reduce((total, item) => total + item.bytes, 0),
    per_call: perCall,
  };
}

/**
 * A neutral receipt for capability probing. Real envelopes come from a run;
 * this exists so a surface can be measured before any task is run against it.
 */
export function probeEnvelope({ command = "query stats", status = "ready" } = {}) {
  return createAgentResult({
    command,
    status,
    code: "MEASUREMENT_PROBE",
    message: "Capability payload probe",
    data: { probe: true },
  });
}
