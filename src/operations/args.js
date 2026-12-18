/**
 * Strict argv parsing shared by the Agent CLI adapters.
 *
 * The historical scripts used `argv.indexOf(flag)`, which silently ignored
 * unknown options and happily forwarded `parseInt("10oops")` into SQL. An
 * Agent that mistypes one flag then pays for a full round trip to discover the
 * mistake, so unknown/duplicate/ambiguous input is rejected here — before any
 * database, filesystem or network work happens.
 */

export class ArgumentError extends Error {
  constructor(message, { code = "INVALID_ARGUMENT", path = null, details = null } = {}) {
    super(message);
    this.name = "ArgumentError";
    this.code = code;
    this.path = path;
    this.details = details;
  }
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function parseInteger(raw, name, { min = null, max = null } = {}) {
  if (!/^-?\d+$/.test(String(raw))) {
    throw new ArgumentError(`${name} must be an integer`, { path: name });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new ArgumentError(`${name} must be a safe integer`, { path: name });
  }
  if (min !== null && value < min) {
    throw new ArgumentError(`${name} must be >= ${min}`, { path: name });
  }
  if (max !== null && value > max) {
    throw new ArgumentError(`${name} must be <= ${max}`, { path: name });
  }
  return value;
}

function parseDate(raw, name) {
  if (!DATE_PATTERN.test(String(raw))) {
    throw new ArgumentError(`${name} must be YYYY-MM-DD`, { path: name });
  }
  const [year, month, day] = String(raw).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) {
    throw new ArgumentError(`${name} is not a real calendar date`, { path: name });
  }
  return String(raw);
}

function coerce(raw, name, spec) {
  const type = spec.type || "string";
  if (type === "integer") return parseInteger(raw, name, spec);
  if (type === "date") return parseDate(raw, name);
  if (type === "enum") {
    const value = String(raw);
    if (!spec.values.includes(value)) {
      throw new ArgumentError(
        `${name} must be one of ${spec.values.join(", ")}`,
        { path: name, details: { allowed: spec.values } },
      );
    }
    return value;
  }
  if (type === "string") {
    if (spec.maxLength !== undefined && String(raw).length > spec.maxLength) {
      throw new ArgumentError(`${name} is too long`, { path: name });
    }
    return String(raw);
  }
  throw new ArgumentError(`${name} has an unsupported type`, { path: name });
}

function readValue(tokens, index, name) {
  const next = tokens[index + 1];
  if (next === undefined || next.startsWith("--")) {
    throw new ArgumentError(`${name} requires a value`, { path: name });
  }
  return next;
}

/**
 * @param {string[]} tokens raw argv slice (no command name)
 * @param {object} spec
   options: { "--limit": { type: "integer", min, max, default } | { type: "boolean" } }
   positionals: [ { name, type, required } ]
   allowUnknown: reject unknown flags (default) instead of ignoring them
 @returns {{ values: object, positionals: object, provided: Set<string> }}
 */
export function parseStrictArgs(tokens, spec = {}) {
  const options = spec.options || {};
  const positionals = spec.positionals || [];
  const values = {};
  const provided = new Set();
  const seenPositionals = [];

  for (const [name, option] of Object.entries(options)) {
    if (option.type === "boolean") {
      values[name] = option.default ?? false;
    } else if (option.default !== undefined) {
      values[name] = option.default;
    }
  }

  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === "--") {
      index += 1;
      while (index < tokens.length) {
        seenPositionals.push(tokens[index]);
        index += 1;
      }
      break;
    }
    if (typeof token === "string" && token.startsWith("--")) {
      let name = token;
      let inlineValue = null;
      const equals = token.indexOf("=");
      if (equals !== -1) {
        name = token.slice(0, equals);
        inlineValue = token.slice(equals + 1);
      }
      const option = options[name];
      if (!option) {
        if (spec.allowUnknown) {
          index += 1;
          continue;
        }
        throw new ArgumentError(`unknown option ${name}`, {
          path: name,
          details: { allowed: Object.keys(options) },
        });
      }
      if (provided.has(name)) {
        throw new ArgumentError(`${name} was provided more than once`, { path: name });
      }
      if (option.type === "boolean") {
        if (inlineValue !== null) {
          if (inlineValue !== "true" && inlineValue !== "false") {
            throw new ArgumentError(`${name} accepts only true or false`, { path: name });
          }
          values[name] = inlineValue === "true";
        } else {
          values[name] = true;
        }
        provided.add(name);
        index += 1;
        continue;
      }
      const raw = inlineValue === null ? readValue(tokens, index, name) : inlineValue;
      values[name] = coerce(raw, name, option);
      provided.add(name);
      index += inlineValue === null ? 2 : 1;
      continue;
    }
    seenPositionals.push(token);
    index += 1;
  }

  const positionalValues = {};
  for (let slot = 0; slot < positionals.length; slot += 1) {
    const definition = positionals[slot];
    const raw = seenPositionals[slot];
    if (raw === undefined) {
      if (definition.required) {
        throw new ArgumentError(`${definition.name} is required`, { path: definition.name });
      }
      if (definition.default !== undefined) {
        positionalValues[definition.name] = definition.default;
      }
      continue;
    }
    positionalValues[definition.name] = definition.type
      ? coerce(raw, definition.name, definition)
      : raw;
  }
  if (seenPositionals.length > positionals.length) {
    throw new ArgumentError(
      `unexpected argument ${JSON.stringify(seenPositionals[positionals.length])}`,
      { path: "argv" },
    );
  }

  return { values, positionals: positionalValues, provided };
}
