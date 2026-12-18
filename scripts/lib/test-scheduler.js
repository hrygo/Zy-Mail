export const DEFAULT_NODE_WORKERS = 12;

// File-level scheduling keeps slow suites from becoming the tail when the
// bounded worker pool starts. It changes order only: every discovered file is
// still passed to node:test exactly once.
const LONG_SUITES = [
  "test/upgrade-resume.test.js",
  "test/upgrade-source-catalog.test.js",
  "test/upgrade-install-coordinator.test.js",
  "test/daily-automation-guard.test.js",
  "test/agent-eval-harness.test.js",
  "test/upgrade-service.test.js",
  "test/upgrade-skill.test.js",
  "test/upgrade-write-intent-tail.test.js",
  "test/upgrade-source.test.js",
  "test/upgrade-accept-resume.test.js",
  "test/upgrade-activation.test.js",
  "test/daily-analysis-read.test.js",
  "packages/dsh-mail/test/upgrade-lifecycle.test.mjs",
  "test/mail-draft-cli.test.js",
  "test/cli-machine-help.test.js",
  "test/cli-query-schema-precision.test.js",
  "test/todo-agent-json.test.js",
  "test/daily-run-isolation.test.js",
  "test/sync-github-snapshot.test.js",
  "test/cli-strict-input.test.js",
  "test/migration-command.test.js",
  "test/login-flow.test.js",
  "test/situations-cli.test.js",
  "test/topics-cli.test.js",
  "test/daily-local-attachment-evidence.test.js",
  "test/send-mail-cli.test.js",
  "test/pipeline-agent-readonly.test.js",
  "test/behavior-eval.test.js",
];

const DEFERRED_WRITERS = new Set(["test/release-package.test.js"]);
const priority = new Map(LONG_SUITES.map((name, index) => [name, index]));

export function scheduleTestFiles(files) {
  return [...files].sort((left, right) => {
    const leftPriority = priority.get(left);
    const rightPriority = priority.get(right);
    if (leftPriority !== undefined || rightPriority !== undefined) {
      if (leftPriority === undefined) return 1;
      if (rightPriority === undefined) return -1;
      return leftPriority - rightPriority || left.localeCompare(right);
    }
    const leftDeferred = DEFERRED_WRITERS.has(left);
    const rightDeferred = DEFERRED_WRITERS.has(right);
    if (leftDeferred !== rightDeferred) return leftDeferred ? 1 : -1;
    return left.localeCompare(right);
  });
}
