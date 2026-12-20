import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { errorAgentResult } from "../src/cli/agent-result.js";
import { schemaForSubcommand } from "../src/cli/command-schemas.js";
import { bundleKnowledgeSchema } from "../src/knowledge/contracts.js";
import { parseSkillFrontmatter } from "../src/skill/validator.js";

const ROOT = resolve(import.meta.dirname, "..");
const read = (relative) => readFileSync(resolve(ROOT, relative), "utf8");

// Every "no shipped document may say this" rule below is about the words
// appearing in a product the agent can read, so it has to be checked against
// everything a product ships. The scan used to cover five named files out of
// the two bundles' thirty-one markdown files, which left twenty-six unchecked
// for exactly the phrases that are forbidden.
function bundleDocs(dir) {
  const docs = {};
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = join(current, entry.name);
      if (entry.isDirectory()) walk(absolute);
      else if (entry.isFile() && entry.name.endsWith(".md")) {
        docs[relative(ROOT, absolute)] = readFileSync(absolute, "utf8");
      }
    }
  };
  walk(resolve(ROOT, dir));
  return docs;
}

const skill = read("skill/SKILL.md");
const sendAndReply = read("skill/references/send-and-reply.md");
const security = read("skill/references/security-and-authorization.md");
const all = bundleDocs("skill");

test("no Skill document recommends the single-turn confirm send to an Agent", () => {
  for (const [name, text] of Object.entries(all)) {
    assert.doesNotMatch(
      text,
      /可用一键 `draft send --input/,
      `${name} must not recommend the one-shot confirm send`,
    );
    assert.doesNotMatch(
      text,
      /在同一回合完成创建、预览与投递/,
      `${name} must not describe merging preview and delivery`,
    );
  }
});

test("legacy CLI confirmation cannot authorize sending in any output mode", () => {
  assert.match(sendAndReply, /`--approved`、`--confirm`、`--force`、token\/handle 或取消 `--agent-json` 都不能批准发送/);
  assert.match(sendAndReply, /用户必须在原生 Zy-Mail App 或一次性受保护审批页批准当前修订/);
});

test("CLI Skill requires bound UI approval before sending or recalling", () => {
  assert.match(skill, /交付原生 Zy-Mail App 的 Deep Link[^\n]+并结束当前回合/);
  assert.match(security, /完整预览后，由用户在原生 Zy-Mail App 或一次性受保护审批页批准当前修订/);
  assert.match(sendAndReply, /结束当前\s*\n?回合|结束当前回合/);
  assert.match(security, /CLI 撤回按\[撤回已发送邮件\]/);
  assert.match(security, /用户在原生 Zy-Mail App 或受保护审批页批准其内容指纹，再回原会话确认继续/);
  const maintenance = read("skill/references/maintenance.md");
  assert.match(maintenance, /--approval-request <approval_request_id> --preview-hash <preview_hash>/);
  assert.doesNotMatch(maintenance, /--approval-token/);
});

test("preview issues locating IDs rather than delivery credentials", () => {
  assert.doesNotMatch(sendAndReply, /handle 由 CLI 管理，只在本回合内使用/);
  assert.match(sendAndReply, /批准请求 ID 只是定位符，不是凭据/);
  assert.match(sendAndReply, /预览不签发 token\/handle/);
  assert.match(sendAndReply, /不要向用户索要 approval token 或 handle/);
});

test("no Skill document turns filename and byte-count checks into a delivery receipt", () => {
  for (const [name, text] of Object.entries(all)) {
    assert.doesNotMatch(
      text,
      /一致即可向用户说明“已送达/,
      `${name} must not claim delivery from name/size checks`,
    );
  }
  assert.match(sendAndReply, /不等于收件端已送达/);
});

test("a broken reply target never silently downgrades to a new email", () => {
  for (const [name, text] of Object.entries(all)) {
    assert.doesNotMatch(
      text,
      /改用 `mode: "new"` 作为新邮件发送/,
      `${name} must not auto-downgrade a reply to a new email`,
    );
  }
  // The rule moved behind the send route with the rest of the send-only text.
  // The entry's remaining job is to make sure that route is reachable; the
  // sweep above is what proves no other shipped document contradicts it.
  assert.match(skill, /\[send-and-reply\]\(references\/send-and-reply\.md\)/);
  assert.match(sendAndReply, /仅在用户明确要求另起新邮件时才改用 `mode: "new"`/);
});

test("next_action is a candidate that still requires authorization checks", () => {
  assert.match(sendAndReply, /核对\s*\n?它指向的对象、参数和当前授权/);
  assert.match(skill, /确认建议的对象、参数与授权/);
  assert.doesNotMatch(sendAndReply, /\*\*按\s*\n?`next_action\.command` 原样执行\*\*/);
  const failure = errorAgentResult({ command: "fixture", error: new Error("Synthetic failure") });
  assert.equal(failure.status, "failed");
  assert.equal(failure.next_action, null);
  assert.match(skill, /按分支交付条件判断整个任务/);
  assert.doesNotMatch(sendAndReply, /终态即完成/);
});

test("documented request-id generation separates independent tasks and matches both public surfaces", () => {
  const code = sendAndReply.match(/node -e "([^"\n]+)"/)?.[1];
  assert.ok(code, "the documented generator must be executable without a shell");
  const generate = () => {
    const result = spawnSync(process.execPath, ["-e", code, "Synthetic independent task"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const keys = [generate(), generate()];
  assert.notEqual(keys[0], keys[1], "independent tasks with the same description need separate keys");
  const patterns = [
    schemaForSubcommand("draft", "create").input_schema.properties.request_id.pattern,
    bundleKnowledgeSchema("write").properties.commands.items.oneOf[0].properties.request_id.pattern,
  ];
  for (const key of keys) for (const pattern of patterns) assert.match(key, new RegExp(pattern));
  assert.match(sendAndReply, /同一操作重试或恢复时沿用原键与原输入/);
  assert.doesNotMatch(read("skill/references/knowledge-capture.md"), /不含.*0\/1\/8\/9/);
});
