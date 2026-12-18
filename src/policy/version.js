/**
 * Single semantic-order comparator for private policy and application versions.
 *
 * Four private copies of this used to live in package.js, discovery.js, provision.js and
 * editor.js, which made upgrade decisions depend on which module asked. Keeping one
 * implementation keeps two rules identical everywhere:
 *   - a released version outranks its own prerelease (1.0.0 > 1.0.0-beta.1);
 *   - input that does not look like a version sorts as 0.0.0 instead of throwing, so an
 *     unreadable installed policy can still be compared against a shipped package.
 */
export function comparePolicyVersions(left, right) {
  const parse = (value) => {
    const match = String(value ?? "").match(/^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?/);
    if (!match) return [0, 0, 0, ""];
    return [Number(match[1]), Number(match[2]), Number(match[3]), match[4] || ""];
  };
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index];
  }
  if (!a[3] && b[3]) return 1;
  if (a[3] && !b[3]) return -1;
  return a[3].localeCompare(b[3]);
}
