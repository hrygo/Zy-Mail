/**
 * Shared async concurrency limiter.
 *
 * Returns resolved results for all tasks. Tasks that throw internally
 * are wrapped as { _error: Error } objects — callers should handle or
 * pre-catch inside each task function.
 */
export async function parallelLimit(tasks, limit) {
  const results = [];
  const executing = new Set();
  for (const task of tasks) {
    const p = task().then(r => { executing.delete(p); return r; });
    executing.add(p);
    results.push(p.catch(e => {
      console.warn("[parallelLimit] Task failed (unhandled):", e.message || e);
      return { _error: e };
    }));
    if (executing.size >= limit) await Promise.race(executing);
  }
  const all = await Promise.all(results);
  const errCount = all.filter(r => r && r._error).length;
  if (errCount > 0) {
    console.warn(`[parallelLimit] ${errCount}/${all.length} task(s) had unhandled errors`);
  }
  return all;
}

/**
 * Beijing Time (CST, UTC+8) offset in milliseconds.
 */
export const CST_OFFSET_MS = 8 * 3600000;

/**
 * Get a Beijing Time (CST, UTC+8) adjusted Date object.
 * @param {Date|string|number} [ref] - Reference date/timestamp
 * @returns {Date}
 */
export function getCstDate(ref) {
  const d = ref ? new Date(ref) : new Date();
  return new Date(d.getTime() + CST_OFFSET_MS);
}

/**
 * Compute a CST (UTC+8) date string from a reference date.
 * @param {Date|string} [ref] - Reference date (default: now)
 * @returns {string} YYYY-MM-DD in CST
 */
export function cstDateStr(ref) {
  return getCstDate(ref).toISOString().slice(0, 10);
}


/**
 * Compute the start (Monday) of the natural ISO week containing the given date.
 * ISO week: Monday=1 .. Sunday=7.
 * @param {Date} d
 * @returns {Date} Monday 00:00 (local of the JS engine; date math is pure)
 */
function startOfWeek(d) {
  const x = new Date(d);
  const day = x.getDay();          // 0=Sun .. 6=Sat
  const diff = day === 0 ? -6 : 1 - day;  // shift back to Monday
  x.setDate(x.getDate() + diff);
  x.setHours(0, 0, 0, 0);
  return x;
}

/**
 * Return [since, until] date strings for the previous natural ISO week
 * (Mon–Sun) relative to the week containing `ref`.
 * If `ref` is already in a week, the previous full week is returned.
 *
 * @param {string|Date} [ref] - reference date (default: today)
 * @returns {{since: string, until: string}} YYYY-MM-DD (until = Sunday)
 */
export function previousNaturalWeek(ref) {
  const today = ref ? new Date(ref) : new Date();
  const thisMonday = startOfWeek(today);
  // Go back 7 days to land on last week's Monday; +6 for Sunday.
  const lastMonday = new Date(thisMonday);
  lastMonday.setDate(thisMonday.getDate() - 7);
  const lastSunday = new Date(lastMonday);
  lastSunday.setDate(lastMonday.getDate() + 6);
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { since: fmt(lastMonday), until: fmt(lastSunday) };
}

/**
 * Return [since, until] date strings for the previous natural calendar month
 * relative to `ref`.
 *
 * @param {string|Date} [ref] - reference date (default: today)
 * @returns {{since: string, until: string}} YYYY-MM-DD (until = last day of month)
 */
export function previousNaturalMonth(ref) {
  const today = ref ? new Date(ref) : new Date();
  // First day of current month
  const firstOfThis = new Date(today.getFullYear(), today.getMonth(), 1);
  // Last day of previous month
  const lastOfPrev = new Date(firstOfThis.getTime() - 1);  // 0 ms before 1st → last day of prev month
  const firstOfPrev = new Date(lastOfPrev.getFullYear(), lastOfPrev.getMonth(), 1);
  const fmt = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  return { since: fmt(firstOfPrev), until: fmt(lastOfPrev) };
}


/**
 * Compute the previous logical date (subtract N days).
 * Pure date-string arithmetic — no timezone ambiguity.
 * @param {string} dateStr - YYYY-MM-DD
 * @param {number} [days=1] - Number of days to subtract
 * @returns {string} YYYY-MM-DD
 */
export function previousDate(dateStr, days = 1) {
  // Use UTC midnight for pure arithmetic — dateStr is just a calendar date,
  // not anchored to any timezone. The original code was correct for this case.
  const d = new Date(dateStr + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/**
 * Compute a CST-normalized date string from a possibly-mixed-format timestamp.
 * Handles both "+08:00" and ".000Z" suffixes correctly by parsing with Date
 * and converting to CST.
 * @param {string} dateStr - ISO date string (may be UTC or CST)
 * @returns {string} YYYY-MM-DD in CST
 */
export function cstDateFromTimestamp(dateStr) {
  if (!dateStr) return "";
  return getCstDate(dateStr).toISOString().slice(0, 10);
}

/**
 * Normalize any ISO timestamp to a consistent CST (+08:00) format.
 * Solves the mixed-format problem where Coremail APIs return different
 * suffixes: listMessages → "+08:00", readMessage → ".000Z".
 *
 * @param {string} isoStr - ISO date string (UTC or CST)
 * @returns {string} ISO string in CST (+08:00) format
 */
export function normalizeTimestamp(isoStr) {
  if (!isoStr) return isoStr;
  return getCstDate(isoStr).toISOString().replace("Z", "+08:00");
}

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const NAIVE_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;
const EXPLICIT_TZ_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Strict ISO-8601 timestamp validation: must be parseable AND carry an
 * explicit timezone (Z or ±HH:MM). Timezone-less values are ambiguous —
 * Date.parse would read them as machine-local time while SQLite reads them
 * as UTC — so they are rejected at write boundaries (ISS-024).
 * @param {unknown} value
 * @returns {boolean}
 */
export function isValidExplicitTimestamp(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  if (!EXPLICIT_TZ_TIMESTAMP_RE.test(text)) return false;
  return Number.isFinite(Date.parse(text));
}

/**
 * Convert a date-filter value (CST calendar date "YYYY-MM-DD" or an ISO
 * timestamp) to Unix epoch milliseconds, anchoring timezone-less values to
 * CST (UTC+8) — the application's canonical calendar. Values with an
 * explicit offset ("+08:00", "Z", …) are parsed by their own offset.
 * Date-only and naive (timezone-less) inputs are strictly validated for
 * calendar validity first: V8 rolls impossible dates like "2026-02-31"
 * over into the next month, which would silently shift filter bounds.
 * This is the single comparison-domain bridge for SQL epoch filters; never
 * compare mixed-format date strings lexicographically (ISS-024).
 * @param {unknown} value
 * @returns {number|null} epoch ms, or null when unparseable
 */
export function parseTimestampToEpochMs(value) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  let iso = text;
  if (DATE_ONLY_RE.test(iso)) {
    if (!isValidCalendarDate(iso)) return null;
    iso += "T00:00:00+08:00";
  } else if (NAIVE_TIMESTAMP_RE.test(iso)) {
    if (!isValidCalendarDate(iso.slice(0, 10))) return null;
    iso = `${iso.replace(" ", "T")}+08:00`;
  }
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Half-open CST calendar-day interval [startMs, endExclusiveMs) for
 * since/until filtering: `since` day starts at 00:00+08:00, `until` day
 * ends at the *next* day's 00:00+08:00 (exclusive). Accepts a bare
 * "YYYY-MM-DD" or a full timestamp; returns null when unparseable.
 * @param {unknown} value
 * @param {'start'|'end'} bound - which edge of the CST day to anchor
 * @returns {number|null} epoch ms
 */
export function cstDayBoundaryMs(value, bound = "start") {
  const ms = parseTimestampToEpochMs(value);
  if (ms === null) return null;
  if (!DATE_ONLY_RE.test(String(value).trim())) return ms;
  const dayStart = new Date(ms);
  if (bound === "end") {
    // UTC+8 has no DST, so +24h from a CST-midnight anchor is exactly next-day 00:00+08:00.
    return dayStart.getTime() + 24 * 3600000;
  }
  return dayStart.getTime();
}

/**
 * Structured logger utility.
 * @param {'info'|'warn'|'error'|'log'} level
 * @param {...any} args
 */
export function log(level, ...args) {
  const ts = new Date().toISOString().slice(11, 19);
  const consoleMethod = console[level] || console.log;
  consoleMethod(`[${ts}] [${level.toUpperCase()}]`, ...args);
}

export const logger = {
  info(...args) { log("info", ...args); },
  warn(...args) { log("warn", ...args); },
  error(...args) { log("error", ...args); },
  log(...args) { log("info", ...args); }
};

/**
 * Consolidated --date argument parser for CLI scripts (feishu-card.js etc.).
 *
 * Validates YYYY-MM-DD once and returns both representations so the file
 * filter and the card-header title can never disagree. ISS review followup:
 * previously two parallel parsers existed in feishu-card.js with different
 * validation rules — --date --all would leave datePrefix as "--all".
 *
 * @param {string[]} argv - process.argv.slice(2)
 * @param {string} todayIso - fallback "YYYY-MM-DD" (typically CST today)
 * @returns {{dateFilter: string|null, datePrefix: string}}
 *   dateFilter drives mdFiles filtering; datePrefix drives card titling.
 */
export function parseDateArgs(argv, todayIso) {
  const idx = argv.indexOf("--date");
  if (idx === -1 || idx === argv.length - 1) {
    return { dateFilter: null, datePrefix: todayIso.replace(/-/g, "") };
  }
  const raw = argv[idx + 1];
  // Reject flag values (--date --all must not treat --all as a date) and
  // enforce a real YYYY-MM-DD calendar date so typos like 2024-13-45 or
  // 2024-02-31 fall back to today rather than silently poisoning the card
  // title. Format check alone (\d{2}) would let through invalid month/day.
  if (raw.startsWith("-") || !isValidCalendarDate(raw)) {
    return { dateFilter: null, datePrefix: todayIso.replace(/-/g, "") };
  }
  return { dateFilter: raw, datePrefix: raw.replace(/-/g, "") };
}

/**
 * Strict YYYY-MM-DD calendar validation. Regex gives shape; Date round-trip
 * catches out-of-range month/day (e.g. 2024-13-45, 2024-02-31) that the shape
 * check alone would accept.
 */
export function isValidCalendarDate(iso) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return false;
  const [y, m, d] = iso.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Check if a process ID (PID) is currently alive.
 * Sends a signal 0 probe. Returns false if dead, invalid, or non-numeric.
 * Treats EPERM (process exists but owned by someone else) as alive.
 * @param {number} pid - Process ID
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

