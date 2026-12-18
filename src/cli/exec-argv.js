/**
 * Carry an isolation preload into a child process.
 *
 * Node's `spawn` and `execFileSync` neither inherit `process.execArgv` nor
 * honour an `execArgv` option — measured on Node 26.9, passing one to `spawn`
 * is silently ignored, so a child launched that way loads modules unhooked
 * while the parent still looks protected. The flags therefore have to travel
 * in argv ahead of the script.
 *
 * This lives in one place on purpose. Two copies of the flag list would drift,
 * and the failure is invisible: the process that does the work simply runs
 * without its guard, and nothing reports an error.
 *
 * Only the flags that establish isolation are carried. Blanket-inheriting
 * would be wrong in the other direction: `--inspect` would make the child
 * fight the parent for the debugger port.
 */
const ISOLATION_EXEC_ARGV_FLAGS = new Set(["--import", "--require"]);

export function isolationExecArgv(argv = process.execArgv) {
  const carried = [];
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (typeof flag !== "string") continue;
    const eq = flag.indexOf("=");
    const name = eq === -1 ? flag : flag.slice(0, eq);
    if (!ISOLATION_EXEC_ARGV_FLAGS.has(name)) continue;
    if (eq !== -1) {
      carried.push(flag);
      continue;
    }
    const value = argv[index + 1];
    if (typeof value !== "string" || value.startsWith("-")) continue;
    carried.push(flag, value);
    index += 1;
  }
  return carried;
}
