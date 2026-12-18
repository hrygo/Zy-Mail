// Shared state between the preload, the isolation guards and the fs wrappers.
//
// The wrappers have to be separate modules — `node:fs` is replaced by pointing
// the resolver at them — so they cannot close over the preload's variables.
// They read the blocked roots from here instead.

export const state = {
  config: null,
  blockedRoots: [],
  record: () => {},
  guardPath: () => {},
  guardBinary: () => {},
  guardCommandLine: () => {},
};

export function refuse(code, message) {
  const error = new Error(code + ": " + message);
  error.code = code;
  error.zymailEvalSandbox = true;
  return error;
}
