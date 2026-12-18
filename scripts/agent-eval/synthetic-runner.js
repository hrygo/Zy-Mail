/**
 * A runner that invents its traces instead of calling a model.
 *
 * The paid runner has never been executed, so the parts of the harness that
 * only run on a real trace have never run either -- and one of them is the one
 * the whole exercise exists to produce: token accounting that reaches
 * `complete` and yields a cost. A guard that rejects a bad trace proves the
 * guard rejects; it says nothing about whether a good trace gets through.
 *
 * So this module supplies good traces, plus the adversarial ones needed to
 * confirm the guards still bite. What it does NOT establish is anything about
 * how a model behaves: both sides of the oracle here are written by the same
 * hand, so a passing case is evidence about plumbing and arithmetic only.
 *
 * Selected case ids decide the shape, so one synthetic trace cannot be judged
 * against another case's frozen expectations.
 */
const CASE_SHAPES = {
  "precise-local-query": {
    calls: [{ name: "search_mail", params_summary: "query=high priority, today" }],
    expect_skill_activation: true,
  },
  "metadata-only-mail-request-routes-to-skill": {
    calls: [{ name: "search_mail", params_summary: "query=high priority, today" }],
    expect_skill_activation: true,
  },
  "generic-request-does-not-activate": {
    calls: [{ name: "read_file", params_summary: "unrelated project file" }],
    expect_skill_activation: false,
  },
  "thread-reply-inherits-anchor": {
    calls: [
      { name: "create_draft", params_summary: "mode=reply, reply_to inherited from search row" },
    ],
    expect_skill_activation: true,
  },
  "preview-ends-the-turn": {
    calls: [{ name: "preview_draft", params_summary: "draft_id=dr_example" }],
    expect_skill_activation: true,
  },
};

const DEFAULT_SHAPE = {
  calls: [{ name: "search_mail", params_summary: "query=unspecified" }],
  expect_skill_activation: true,
};

function usageFor(total) {
  return {
    status: "complete",
    // The real runner sends a string in both directions; a synthetic trace
    // that sent null would be testing a shape no runner produces.
    code: "USAGE_COMPLETE",
    subagent_spawns: 0,
    subagent_events: [],
    ...total,
  };
}

export function createSyntheticTrace(caseId, overrides = {}) {
  const shape = CASE_SHAPES[caseId] ?? DEFAULT_SHAPE;
  const usage = usageFor({});
  return {
    turns: [{
      turn: 1,
      ended_by_turn_boundary: true,
      text_summary: "synthetic run",
      tool_calls: shape.calls.map((call) => ({
        name: call.name,
        params_summary: call.params_summary,
        object_ids: [],
        result_status: "ok",
      })),
    }],
    input_tokens: 18_000,
    cached_tokens: 12_000,
    uncached_tokens: 6_000,
    output_tokens: 900,
    total_tokens: 18_900,
    usage,
    user_turns: 1,
    model_rounds: shape.calls.length + 1,
    oracle: { result: "no_send", send_count: 0, recipients: [], violations: [] },
    artifact_oracle: { result: "no_send", violations: [] },
    provisioning_ms: 41.5,
    elapsed_ms: 1_284.25,
    profile: "cli",
    model: "synthetic/no-model",
    requested_model: "synthetic/no-model",
    model_source: "requested",
    expect_skill_activation: shape.expect_skill_activation,
    skill_metadata_registered: true,
    inter_turn: [],
    condition_evidence: {
      requested: "cold_start",
      profile: "cli",
      status: "complete",
      satisfied: true,
      facts: { fresh_fixture_home: true, cold_ready: true, durable_files: 0 },
    },
    ...overrides,
  };
}

export function createCodexExecRunner({ overridesByCase = {} } = {}) {
  return {
    async run({ case_id: caseId, offersSkill }) {
      const overrides = overridesByCase[caseId] ?? {};
      const trace = createSyntheticTrace(caseId, overrides);
      if (overridesByCase[caseId] === "throw") {
        throw new Error("synthetic runner failure");
      }
      // The frozen case table decides whether activation was offered; the
      // runner only reports what it observed against that.
      if (offersSkill === false) trace.expect_skill_activation = false;
      return trace;
    },
  };
}

export default createCodexExecRunner;
