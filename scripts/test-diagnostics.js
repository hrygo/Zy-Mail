/**
 * The minimum supported Node runtime emits this diagnostic for node:sqlite.
 * Keep every other stderr line observable; never suppress process warnings.
 */
export function withoutSqliteExperimentalWarning(stderr) {
  return stderr.replace(
    /^\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\r?\n(?:\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n)?/gm,
    "",
  );
}
