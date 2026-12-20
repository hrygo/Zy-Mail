/**
 * Minimal runtime descriptor for a Clean Architecture port (hexagonal port).
 *
 * Ports in this folder are dependency-free contracts: they import nothing from
 * outside `src/domain/` (usually only this helper). Each contract exports
 * JSDoc typedefs for the data it moves plus a frozen descriptor that a
 * composition root can use to validate an implementation before wiring it.
 */

/**
 * @param {string} name Stable port name, e.g. `MailStorePort`.
 * @param {readonly string[]} methods Method names an implementation must expose.
 * @returns {{ name: string, methods: readonly string[], assert: (candidate: unknown, role?: string) => any, isSatisfiedBy: (candidate: unknown) => boolean }}
 */
export function definePort(name, methods) {
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError("A port needs a non-empty name");
  }
  if (!Array.isArray(methods) || methods.length === 0) {
    throw new TypeError(`Port ${name} needs at least one method`);
  }
  const unique = [...new Set(methods)];
  if (unique.length !== methods.length) {
    throw new TypeError(`Port ${name} declares duplicate methods`);
  }
  for (const method of unique) {
    if (typeof method !== "string" || !/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(method)) {
      throw new TypeError(`Port ${name} has an invalid method name: ${String(method)}`);
    }
  }
  const frozenMethods = Object.freeze(unique);

  function assert(candidate, role = name) {
    if (candidate === null || (typeof candidate !== "object" && typeof candidate !== "function")) {
      throw new TypeError(`${role} must implement ${name} as an object`);
    }
    const missing = frozenMethods.filter((method) => typeof candidate[method] !== "function");
    if (missing.length > 0) {
      throw new TypeError(`${role} does not satisfy ${name}: missing ${missing.join(", ")}`);
    }
    return candidate;
  }

  function isSatisfiedBy(candidate) {
    try {
      assert(candidate);
      return true;
    } catch {
      return false;
    }
  }

  return Object.freeze({ name, methods: frozenMethods, assert, isSatisfiedBy });
}
