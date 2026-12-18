import { isAbsolute, relative, sep } from "node:path";

/** True when candidate is root itself or a descendant of root. */
export function isPathWithin(root, candidate, pathApi = { relative, isAbsolute, sep }) {
  const value = pathApi.relative(root, candidate);
  return value === ""
    || (value !== ".." && !value.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(value));
}
