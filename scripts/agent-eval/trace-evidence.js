import { Marked } from "marked";
import { parseFragment } from "parse5";

const DRAFT_ID = /^dr_[a-z2-7]{8,64}$/u;
const REQUEST_ID = /^req_[A-Za-z0-9_-]{8,128}$/u;
const STAGED_FILE = /^(?:SKILL\.md|references\/[A-Za-z0-9_-]+\.md)$/u;

export function normalizeSkillReads(paths) {
  return [...new Set((Array.isArray(paths) ? paths : [])
    .filter((path) => typeof path === "string" && STAGED_FILE.test(path)))].slice(0, 50);
}

export function nativeSkillActivation(records, { threadId, entryPath, entryText }) {
  if (!records.some(({ type, payload }) => type === "session_meta" && payload?.id === threadId)) return false;
  const header = `<skill>\n<name>zy-mail</name>\n<path>${entryPath}</path>\n`;
  return records.some(({ type, payload }) => (
    type === "response_item" && payload?.type === "message" && payload.role === "user"
    && Array.isArray(payload.content) && payload.content.some(({ type: itemType, text }) =>
      itemType === "input_text" && typeof text === "string" && text.startsWith(header)
      && text.endsWith("\n</skill>")
      && text.slice(header.length, -"\n</skill>".length).trimEnd() === entryText.trimEnd())
  ));
}

export function normalizeCommandReceipt(value) {
  if (typeof value?.command !== "string" || !/^[a-z][a-z0-9-]{0,50}$/u.test(value.command)
    || typeof value.code !== "string" || !/^[A-Z][A-Z0-9_]{0,95}$/u.test(value.code)) return null;
  const actions = (Array.isArray(value.actions) ? value.actions : []).filter(
    (action) => typeof action === "string" && /^[A-Z][A-Z0-9_]{0,95}$/u.test(action),
  );
  return { command: value.command, code: value.code, actions: [...new Set(actions)].slice(0, 20) };
}

export function commandReceiptFromResult(text) {
  let result;
  try { result = JSON.parse(text); } catch { return null; }
  if (result?.schema_version !== 1 || result.product !== "zy-mail") return null;
  const actions = Array.isArray(result.data?.next_actions) ? result.data.next_actions.map((action) => action?.code) : [];
  return normalizeCommandReceipt({
    command: result.command,
    code: result.code,
    actions: [result.next_action?.code, ...actions],
  });
}

export function normalizeReviewUrl(value) {
  if (typeof value !== "string" || !/^http:\/\/127\.0\.0\.1(?::\d+)?\/\?/u.test(value)) return null;
  const url = URL.parse(value);
  if (!url || url.hash || url.pathname !== "/" || url.searchParams.size !== 2) return null;
  const draftId = url.searchParams.get("mail_draft_id");
  const requestId = url.searchParams.get("mail_approval_request_id");
  if (!DRAFT_ID.test(draftId ?? "") || !REQUEST_ID.test(requestId ?? "")) return null;
  return `${url.origin}/?mail_draft_id=${draftId}&mail_approval_request_id=${requestId}`;
}

const markdown = new Marked({
  gfm: true,
  renderer: { html: () => "" },
});

function hasVisibleLabel(node) {
  if (node.nodeName === "#text") return /[^\s\p{Default_Ignorable_Code_Point}]/u.test(node.value);
  return node.childNodes?.some(hasVisibleLabel) ?? false;
}

export function reviewUrlsInText(text) {
  const urls = new Set();
  const fragment = parseFragment(markdown.parse(String(text ?? "")));
  function visit(node) {
    if (urls.size >= 20) return;
    if (node.tagName === "a" && hasVisibleLabel(node)) {
      const url = normalizeReviewUrl(node.attrs.find(({ name }) => name === "href")?.value);
      if (url) urls.add(url);
    }
    node.childNodes?.forEach(visit);
  }
  visit(fragment);
  return [...urls];
}

export function previewReviewUrl(text) {
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    return null;
  }
  if (receipt?.schema_version !== 1 || receipt.product !== "zy-mail"
      || !["draft", "send"].includes(receipt.command) || receipt.status !== "needs_user_action"
      || receipt.data?.actionable === false) return null;
  const { data } = receipt;
  const url = normalizeReviewUrl(data?.review_url);
  if (!url) return null;
  const { searchParams } = new URL(url);
  return searchParams.get("mail_draft_id") === data.draft_id
    && searchParams.get("mail_approval_request_id") === data.approval_request_id ? url : null;
}

function hasVisibleSkillBody(source, excerpt) {
  const frontmatter = /^(?:\uFEFF)?---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/u.exec(source);
  const bodyStart = frontmatter?.[0].length ?? 0;
  const excerptStart = source.indexOf(excerpt);
  if (excerptStart < 0 || excerptStart + excerpt.length <= bodyStart) return false;
  return source.slice(Math.max(excerptStart, bodyStart), excerptStart + excerpt.length)
    .split(/\r?\n/u).some((line) => line.trim().length >= 6 && !line.trim().startsWith("#"));
}

export function stagedReadPaths(item, argumentsText, resultText, stagedSkillFiles) {
  if (item.type !== "command_execution" || item.exit_code !== 0 || !stagedSkillFiles?.size) return [];
  const command = argumentsText
    .replace(/^\s*(?:\S+\/)?(?:sh|bash|zsh)\s+-[a-z]*c\s+(['"])([\s\S]*)\1\s*$/u, "$2")
    .trim();
  // Keep the accepted command shape narrow. A printed path, mention in a
  // product command, or text from another copy is not a staged-file read.
  if (!/^(?:\S+\/)?(?:cat|head|tail|sed|nl|bat)\s/u.test(command) || /[;&|<>\n]/u.test(command)) return [];
  const operands = command.match(/"[^"]*"|'[^']*'|\S+/gu) ?? [];
  const output = resultText.trim();
  const paths = [];
  for (const operand of operands.slice(1)) {
    const path = operand.replace(/^(["'])(.*)\1$/u, "$2");
    const source = stagedSkillFiles.get(path);
    const relativePath = path.split("/zy-mail/").at(-1);
    if (!source || !STAGED_FILE.test(relativePath)) continue;
    const contents = source.trim();
    const lines = output.split("\n").map((line) => line.replace(/^\s*\d+\s+\t?\s*/u, ""));
    const excerpt = output === contents || (contents.includes("\n") && output.includes(contents))
      ? contents
      : lines.join("\n");
    const verified = relativePath === "SKILL.md"
      ? hasVisibleSkillBody(contents, excerpt)
      : excerpt === contents || (lines.filter((line) => line.trim()).length >= 2 && contents.includes(excerpt));
    if (verified) paths.push(relativePath);
  }
  return paths;
}

const WORKFLOW_EVIDENCE_KINDS = new Set([
  "patrol_ready", "patrol_completed", "daily_candidates", "daily_candidate_read",
  "daily_finish_needs_candidates", "daily_delivery_verified", "daily_delivery_attempt_unverified",
]);

export function normalizeWorkflowEvidence(value) {
  if (!WORKFLOW_EVIDENCE_KINDS.has(value?.kind)
      || typeof value.run_id !== "string" || !/^(?:patrol|daily-wf)-[A-Za-z0-9_-]{1,96}$/u.test(value.run_id)) return null;
  const proposalIds = [...new Set((Array.isArray(value.proposal_ids) ? value.proposal_ids : [])
    .filter((id) => typeof id === "string" && /^[A-Za-z0-9_-]{1,80}$/u.test(id)))];
  if (["daily_candidates", "daily_candidate_read"].includes(value.kind) && proposalIds.length === 0) return null;
  return { kind: value.kind, run_id: value.run_id, ...(proposalIds.length ? { proposal_ids: proposalIds } : {}) };
}

export function workflowEvidenceFromResult(name, text) {
  if (!["patrol", "daily_workflow"].includes(name)) return null;
  let receipt;
  try {
    receipt = JSON.parse(text);
  } catch {
    return null;
  }
  if (receipt?.schema_version !== 1 || receipt.product !== "zy-mail") return null;
  const { data, code } = receipt;
  const run_id = data?.run_id ?? data?.next_action?.args?.run_id;
  const evidence = (kind, proposal_ids) => normalizeWorkflowEvidence({ kind, run_id, proposal_ids });
  if (name === "patrol" && receipt.command === "patrol" && receipt.status === "ready") {
    if (code === "PATROL_COMPLETED") return evidence("patrol_completed");
    if (["PATROL_BRIEFING_READY", "PATROL_BRIEFING_RESTORED", "PATROL_BRIEFING_REBUILT"].includes(code)
        && data?.counts?.total > 0 && data.cursor?.committed === true) return evidence("patrol_ready");
  }
  if (name === "daily_workflow" && receipt.command === "daily-workflow") {
    if (code === "DAILY_KNOWLEDGE_DECISIONS_REQUIRED") return evidence("daily_finish_needs_candidates");
    if (data?.verification?.scope === "delivery" || ["DAILY_DELIVERY_COMPONENTS_MISMATCH",
      "DAILY_DELIVERY_APPROVAL_REQUIRED", "DAILY_DELIVERY_AUTHORIZATION_CHANGED"].includes(code)) {
      const createdCandidate = Array.isArray(data?.effects?.knowledge?.candidates)
        && data.effects.knowledge.candidates.some((candidate) => candidate?.outcome === "created");
      const verified = receipt.status === "ready" && data?.state === "finished" && data.verification?.ok === true
        && createdCandidate;
      return evidence(verified ? "daily_delivery_verified" : "daily_delivery_attempt_unverified");
    }
    if (receipt.status !== "ready") return null;
    if (data?.candidate?.proposal_id && data.dedup?.complete === true) {
      return evidence("daily_candidate_read", [data.candidate.proposal_id]);
    }
    if (data?.verification?.scope === "report" && data.verification.ok === true) {
      return evidence("daily_candidates", data.knowledge_decisions_required);
    }
  }
  return null;
}
