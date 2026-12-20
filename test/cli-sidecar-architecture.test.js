import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const read = (relativePath) => readFileSync(resolve(ROOT, relativePath), "utf8");

test("bin/zy-mail.js is a thin composition root: headless container + router dispatch only", () => {
  const source = read("bin/zy-mail.js");
  assert.ok(source.split("\n").length < 120, "bin should stay a thin entry");
  assert.match(source, /import \{ createHeadlessContainer \} from "\.\.\/src\/composition\/headless-container\.js";/);
  assert.match(source, /createHeadlessContainer\(\{/);
  assert.match(source, /dispatchCliCommand\(\{ container \}\)/);
  const imports = source.split("\n").filter((line) => line.startsWith("import ")).join("\n");
  assert.doesNotMatch(imports, /ui-container|createUiContainer|approve-draft/, "headless CLI must not import the grant use case");
  assert.doesNotMatch(source, /switch \(cmd\)/, "command routing lives in src/adapters/cli/router.js");
  for (const domain of ["mail", "draft", "action", "pipeline", "knowledge", "auth", "doctor"]) {
    assert.ok(existsSync(resolve(ROOT, "src/adapters/cli/commands", `${domain}.js`)), `${domain} command module exists`);
  }
  assert.ok(existsSync(resolve(ROOT, "src/adapters/cli/presenter.js")));
  assert.ok(existsSync(resolve(ROOT, "src/adapters/cli/router.js")));
});

test("the sidecar approval route goes through the UI container's ApproveDraft use case", () => {
  const server = read("src/adapters/sidecar/server.js");
  assert.match(server, /import \{ createSidecarUiContainer \} from "\.\/approval-container\.js";/);
  assert.match(server, /createSidecarUiContainer\(\{/);
  assert.match(server, /uiContainer,/);

  const route = read("src/adapters/sidecar/routes/mail-drafts.js");
  assert.match(route, /await approveDraft\.execute\(\{/);
  assert.doesNotMatch(route, /approvalGrantsService\.approveFromLocalUi\(/);
  assert.match(route, /uiContainer\?\.useCases\?\.approveDraft/);

  const adapter = read("src/adapters/sidecar/approval-container.js");
  assert.match(adapter, /import \{ createUiContainer \} from "\.\.\/\.\.\/composition\/ui-container\.js";/);
  assert.match(adapter, /export function createSidecarUiContainer/);
});

test("draft/mail request validation lives in application modules, not in the sidecar routes", () => {
  const draftRoute = read("src/adapters/sidecar/routes/mail-drafts.js");
  const mailRoute = read("src/adapters/sidecar/routes/mail.js");
  assert.match(draftRoute, /from "\.\.\/\.\.\/\.\.\/application\/draft\/draft-request-validation\.js"/);
  assert.match(mailRoute, /from "\.\.\/\.\.\/\.\.\/application\/mail\/mail-query-request\.js"/);
  assert.doesNotMatch(draftRoute, /^function parseListQuery\(/m);
  assert.doesNotMatch(draftRoute, /^function assertApprovalBinding\(/m);
  assert.doesNotMatch(mailRoute, /^function parseTodayQuery\(/m);
  assert.doesNotMatch(mailRoute, /^function parseFocusQuery\(/m);
  assert.doesNotMatch(mailRoute, /^function parseWaitingCandidatesQuery\(/m);

  for (const file of ["src/application/draft/draft-request-validation.js", "src/application/mail/mail-query-request.js"]) {
    const source = read(file);
    for (const line of source.split("\n").filter((value) => value.startsWith("import "))) {
      assert.match(line, /"(\.\.\/errors\.js|\.\.\/\.\.\/domain\/ids\.js)"/, `${file}: only application/domain imports`);
    }
    assert.doesNotMatch(source, /fastify|req\.|reply\./);
  }
});
