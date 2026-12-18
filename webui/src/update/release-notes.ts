export const RELEASE_HISTORY_MARKER = "--- 历史版本摘要 ---";

export type ReleaseHistoryEntry = {
  version: string;
  date: string;
  body: string;
};

export type ParsedUpgradeReleaseNotes = {
  /** Primary release notes for the target version (without coverage header or history section). */
  primaryBody: string;
  /** Bullet lines extracted from the primary release notes. */
  primaryBullets: string[];
  /** Coverage line embedded in the signed release notes, if any (e.g., "覆盖版本 v1.20.2 → v1.20.3"). */
  embeddedCoverage: string | null;
  /** Intermediate versions strictly between currentVersion and targetVersion (newest first). */
  skippedVersions: ReleaseHistoryEntry[];
  /** Whether the user is skipping one or more intermediate versions. */
  isMultiVersionJump: boolean;
  /** Total versions included in this upgrade (1 for single-step, 1 + skippedVersions.length for jumps). */
  includedVersionCount: number;
  /** Human-readable upgrade range label for the current user. */
  rangeLabel: string | null;
};

function parseSemver(version: string | null | undefined): [number, number, number] | null {
  if (!version) return null;
  const cleaned = version.trim().replace(/^v/i, "");
  const match = /^(\d+)\.(\d+)\.(\d+)$/u.exec(cleaned);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareStableVersions(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.localeCompare(b, "en", { numeric: true });
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

function parseHistoryEntries(historyBlock: string): ReleaseHistoryEntry[] {
  const headingRe = /^## v(\d+\.\d+\.\d+)(?:\s*\(([^)]+)\))?\s*$/gmu;
  const matches = [...historyBlock.matchAll(headingRe)];
  const entries: ReleaseHistoryEntry[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const version = matches[i][1];
    const date = matches[i][2]?.trim() || "";
    const start = (matches[i].index ?? 0) + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : historyBlock.length;
    const body = historyBlock.slice(start, end).trim();
    if (body) entries.push({ version, date, body });
  }
  return entries;
}

/**
 * Tailors a signed release_summary to the user's installed version:
 * - Adjacent single-step upgrade (e.g. 1.20.2 -> 1.20.3): shows only the target version's notes.
 * - Multi-version jump (e.g. 1.20.1 -> 1.20.3): includes intermediate versions strictly between
 *   currentVersion and targetVersion so users never miss skipped features or migration notices.
 * - Legacy single-version summaries without history marker: preserved verbatim.
 */
export function parseReleaseSummaryForUpgrade({
  rawSummary,
  targetVersion,
  currentVersion,
}: {
  rawSummary: string;
  targetVersion: string;
  currentVersion?: string | null;
}): ParsedUpgradeReleaseNotes {
  const normalized = rawSummary.replace(/\r\n/g, "\n").trim();
  const markerIndex = normalized.indexOf(`\n${RELEASE_HISTORY_MARKER}`);
  const primarySection = markerIndex >= 0 ? normalized.slice(0, markerIndex).trim() : normalized;
  const historySection = markerIndex >= 0
    ? normalized.slice(markerIndex + RELEASE_HISTORY_MARKER.length + 1).trim()
    : "";

  const lines = primarySection.split("\n");
  const coverageMatch = /^覆盖版本 v(\d+\.\d+\.\d+) → v(\d+\.\d+\.\d+)$/u.exec(lines[0]?.trim() || "");
  const embeddedCoverage = coverageMatch ? lines.shift()!.trim() : null;
  const embeddedFrom = coverageMatch ? coverageMatch[1] : null;
  const primaryBody = lines.join("\n").trim();
  const primaryBullets = lines.filter((line) => /^\s*[•-] /u.test(line));

  const cleanCurrent = parseSemver(currentVersion) ? currentVersion!.trim().replace(/^v/i, "") : null;
  const cleanTarget = parseSemver(targetVersion) ? targetVersion.trim().replace(/^v/i, "") : null;

  const allHistory = historySection ? parseHistoryEntries(historySection) : [];
  const skippedVersions = cleanCurrent && cleanTarget
    ? allHistory.filter(
        (entry) => compareStableVersions(entry.version, cleanCurrent) > 0
          && compareStableVersions(entry.version, cleanTarget) < 0,
      )
    : [];

  const isMultiVersionJump = Boolean(
    skippedVersions.length > 0
    || (cleanCurrent && embeddedFrom && compareStableVersions(cleanCurrent, embeddedFrom) < 0),
  );

  const includedVersionCount = 1 + skippedVersions.length;
  let rangeLabel: string | null = embeddedCoverage;
  if (cleanCurrent && cleanTarget && compareStableVersions(cleanCurrent, cleanTarget) < 0) {
    if (isMultiVersionJump && skippedVersions.length > 0) {
      rangeLabel = `跨版本升级：v${cleanCurrent} → v${cleanTarget}（含 ${includedVersionCount} 个版本更新）`;
    } else if (isMultiVersionJump) {
      rangeLabel = `跨版本升级：v${cleanCurrent} → v${cleanTarget}`;
    } else if (embeddedCoverage) {
      rangeLabel = embeddedCoverage;
    } else {
      rangeLabel = `覆盖版本 v${cleanCurrent} → v${cleanTarget}`;
    }
  }

  return {
    primaryBody,
    primaryBullets,
    embeddedCoverage,
    skippedVersions,
    isMultiVersionJump,
    includedVersionCount,
    rangeLabel,
  };
}

export type ReleaseInlineToken =
  | { kind: "text"; text: string }
  | { kind: "strong"; text: string }
  | { kind: "code"; text: string }
  | { kind: "link"; label: string; href: string };

export type ReleaseNoteBlock =
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; items: string[] }
  | { kind: "paragraph"; text: string }
  | { kind: "divider"; label?: string };

const KNOWN_SECTION_HEADINGS = new Set([
  "本次优化与改进",
  "主要功能与改进",
  "稳定性与修复",
  "安装和升级",
  "安装与升级",
  "升级说明",
  "注意事项",
  "已知问题",
]);

export function parseReleaseInlineTokens(text: string): ReleaseInlineToken[] {
  const tokens: ReleaseInlineToken[] = [];
  const pattern = /\*\*([^*\n]+)\*\*|`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\n]+)\)/gu;
  let lastIndex = 0;

  for (const match of text.matchAll(pattern)) {
    const start = match.index ?? 0;
    if (start > lastIndex) {
      tokens.push({ kind: "text", text: text.slice(lastIndex, start) });
    }
    if (match[1] !== undefined) {
      tokens.push({ kind: "strong", text: match[1] });
    } else if (match[2] !== undefined) {
      tokens.push({ kind: "code", text: match[2] });
    } else if (match[3] !== undefined && match[4] !== undefined) {
      const label = match[3].trim();
      const target = match[4].trim();
      if (/^https?:\/\//iu.test(target)) {
        tokens.push({ kind: "link", label, href: target });
      } else {
        tokens.push({ kind: "text", text: label });
      }
    }
    lastIndex = start + match[0].length;
  }

  if (lastIndex < text.length) {
    tokens.push({ kind: "text", text: text.slice(lastIndex) });
  }
  return tokens;
}

/**
 * Parses a release-notes body (plain text or Markdown) into structured blocks
 * so the update modal renders headings, lists, bold lead-ins, code spans, and links cleanly.
 */
export function parseReleaseNotesBlocks(text: string): ReleaseNoteBlock[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const blocks: ReleaseNoteBlock[] = [];
  let paragraphLines: string[] = [];
  let listItems: string[] = [];

  const flushParagraph = () => {
    if (paragraphLines.length > 0) {
      blocks.push({ kind: "paragraph", text: paragraphLines.join("\n") });
      paragraphLines = [];
    }
  };
  const flushList = () => {
    if (listItems.length > 0) {
      blocks.push({ kind: "list", items: listItems });
      listItems = [];
    }
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      flushParagraph();
      flushList();
      continue;
    }

    const dividerMatch = /^-{3,}\s*(.*?)\s*-{3,}$/u.exec(trimmed) || /^-{3,}$/u.exec(trimmed);
    if (dividerMatch) {
      flushParagraph();
      flushList();
      blocks.push({ kind: "divider", label: dividerMatch[1]?.trim() || undefined });
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+)$/u.exec(trimmed);
    if (headingMatch) {
      flushParagraph();
      flushList();
      blocks.push({ kind: "heading", level: headingMatch[1].length, text: headingMatch[2].trim() });
      continue;
    }

    if (KNOWN_SECTION_HEADINGS.has(trimmed)) {
      flushParagraph();
      flushList();
      blocks.push({ kind: "heading", level: 2, text: trimmed });
      continue;
    }

    const bulletMatch = /^(?:[•\-*])\s+(.+)$/u.exec(trimmed);
    if (bulletMatch) {
      flushParagraph();
      listItems.push(bulletMatch[1].trim());
      continue;
    }

    flushList();
    paragraphLines.push(trimmed);
  }

  flushParagraph();
  flushList();
  return blocks;
}
