import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { createDatabase } from '../src/db/driver.js';
import { buildAnalysisScaffold, buildDailyAnalysisPack } from '../src/services/daily-analysis-pack.js';
import { cleanupFixture, createCliFixture, insertInbound } from './helpers/cli-fixtures.js';

const root = resolve(import.meta.dirname, '..');
const cli = resolve(root, 'bin/zy-mail.js');
const date = '2026-08-27';

// Four To recipients plus two Cc ones, with the configured local account in To
// only on even indexes, so the compact projection has a real positive and
// negative principal case to aggregate.
function recipientPlan(i) {
  return {
    to_addr: 'me@example.test',
    to_list: JSON.stringify([`Colleague ${i} <peer${i}@example.com>`,
      i % 2 === 0 ? 'me@example.test' : 'other@example.com', 'third@example.com', 'fourth@example.com']),
    cc_list: JSON.stringify([`cc1-${i}@example.com`, `cc2-${i}@example.com`]),
  };
}

function command(fixture, args, input) {
  const result = spawnSync(process.execPath, [cli, ...args, '--agent-json'], {
    cwd: root,
    env: { ...process.env, HOME: fixture.home, ZYMAIL_HOME: fixture.home, NODE_ENV: 'test', ZYMAIL_TEST_NOW: `${date}T10:00:00+08:00` },
    encoding: 'utf8', input: input === undefined ? undefined : JSON.stringify(input), timeout: 30000,
  });
  assert.ok(result.stdout, result.stderr);
  return { ...result, envelope: JSON.parse(result.stdout) };
}

function dailyFixture({ count = 4, long = false, signingKey = null, recipients = null, repeats = null } = {}) {
  const fixture = createCliFixture();
  writeFileSync(join(fixture.home, 'config.toml'), '[user]\nemail = "me@example.test"\n[hindsight]\nmode = "off"\n');
  if (signingKey) {
    const directory = join(fixture.data, 'workspace', 'cache');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'knowledge-signing-key'), signingKey, { mode: 0o600 });
  }
  mkdirSync(join(fixture.home, 'data', 'attachments', 'mail'), { recursive: true });
  writeFileSync(join(fixture.home, 'data', 'attachments', 'mail', 'note.txt'), 'fixture attachment');
  for (let i = 0; i < count; i += 1) {
    const body = (`邮件${i} emoji😀 English \\"quoted\\"\n`).repeat(repeats ?? (long ? 220 : 75));
    const emailId = insertInbound(fixture.db, {
      message_id: `message-${i}@example.test`, subject: `主题 ${i} 😀`, text_body: body,
      date: `2026-08-${String(1 + Math.floor(i / 2)).padStart(2, '0')}T08:00:00+08:00`,
      ...(recipients ? recipients(i) : {}),
    });
    fixture.db.prepare('UPDATE emails SET api_mid=? WHERE id=?').run(`api-${i}`, emailId);
    fixture.db.prepare('INSERT INTO classifications (email_id,level) VALUES (?,?)').run(emailId, ['P0', 'P1', 'P2'][i % 3]);
    if (i === 0) fixture.db.prepare(`INSERT INTO attachments
      (email_id,remote_id,filename,mime_type,size,parsed_path) VALUES (?,?,?,?,?,?)`)
      .run(emailId, 'attachment-1', 'note.txt', 'text/plain', 18, 'mail/note.txt');
  }
  fixture.db.close();
  const daily = command(fixture, ['daily', date]);
  assert.equal(daily.status, 0, daily.stderr);
  assert.ok(daily.envelope.data.run_id);
  fixture.runId = daily.envelope.data.run_id;
  fixture.daily = daily.envelope;
  fixture.input = JSON.parse(readFileSync(join(fixture.data, 'agent-analysis-input.json'), 'utf8'));
  fixture.scaffold = JSON.parse(readFileSync(join(fixture.data, 'agent-analysis-scaffold.json'), 'utf8'));
  return fixture;
}

function readPage(fixture, input) {
  return command(fixture, ['pipeline', 'analysis-read', '--input', '-'], {
    run_id: fixture.runId, report_date: date, ...input,
  });
}

function collect(fixture, section, maxBytes = 4096) {
  let cursor = null;
  let summary;
  const parts = new Map();
  let pages = 0;
  let bytes = 0;
  do {
    const result = readPage(fixture, { section, max_bytes: maxBytes, ...(cursor ? { cursor } : {}) });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.envelope.code, 'PIPELINE_ANALYSIS_INPUT_READY');
    assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= maxBytes, `page exceeded ${maxBytes} bytes`);
    bytes += Buffer.byteLength(result.stdout, 'utf8');
    assert.equal(result.envelope.side_effects.local_read, true);
    assert.equal(result.envelope.side_effects.local_write, false);
    const data = result.envelope.data;
    assert.equal(data.run_id, fixture.runId);
    assert.equal(data.section, section);
    if (!pages) summary = data.summary;
    for (const fragment of data.fragments) {
      const previous = parts.get(fragment.record_index) ?? { text: '', end: 0, kind: fragment.kind };
      assert.equal(fragment.start, previous.end);
      assert.equal(fragment.end - fragment.start, Array.from(fragment.json).length);
      assert.equal(fragment.complete, fragment.end === fragment.total_chars);
      assert.doesNotMatch(fragment.json, /\uFFFD/);
      previous.text += fragment.json;
      previous.end = fragment.end;
      previous.total = fragment.total_chars;
      parts.set(fragment.record_index, previous);
    }
    assert.equal(data.has_more, Boolean(data.next_cursor));
    cursor = data.next_cursor;
    pages += 1;
    assert.ok(pages < 400, 'pagination must make progress');
  } while (cursor);
  const records = [...parts.entries()].sort(([a], [b]) => a - b).map(([index, value]) => {
    assert.equal(value.end, value.total);
    const record = JSON.parse(value.text);
    assert.equal(record.kind, value.kind);
    return { index, ...record };
  });
  return { summary, records, pages, bytes };
}

function pageStats(fixture, section, maxBytes) {
  let cursor = null, pages = 0, first = 0, bytes = 0;
  do {
    const result = readPage(fixture, { section, ...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
      ...(cursor ? { cursor } : {}) });
    assert.equal(result.status, 0, result.stdout);
    const size = Buffer.byteLength(result.stdout, 'utf8');
    if (!pages) first = size;
    bytes += size;
    assert.ok(maxBytes === undefined || size <= maxBytes, `page exceeded ${maxBytes} bytes`);
    cursor = result.envelope.data.next_cursor;
    pages += 1;
    assert.ok(pages < 400, 'pagination must make progress');
  } while (cursor);
  return { pages, first, bytes };
}

function collectHandoff(fixture, { projection, maxBytes } = {}) {
  const records = [];
  let cursor = null;
  let pages = 0;
  let bytes = 0;
  let first = null;
  let totalRecords = null;
  do {
    const result = readPage(fixture, { section: 'handoff',
      ...(projection === undefined ? {} : { projection }),
      ...(maxBytes === undefined ? {} : { max_bytes: maxBytes }),
      ...(cursor ? { cursor } : {}) });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.envelope.code, 'PIPELINE_ANALYSIS_INPUT_READY');
    const { data } = result.envelope;
    assert.equal(data.section, 'handoff');
    assert.equal(data.has_more, Boolean(data.next_cursor));
    assert.ok(data.records.length > 0);
    assert.ok(Number.isInteger(data.read_ms) && data.read_ms >= 0);
    if (maxBytes !== undefined) assert.ok(Buffer.byteLength(result.stdout, 'utf8') <= maxBytes);
    totalRecords ??= data.total_records;
    assert.equal(data.total_records, totalRecords);
    first ??= result;
    records.push(...data.records);
    bytes += Buffer.byteLength(result.stdout, 'utf8');
    cursor = data.next_cursor;
    pages += 1;
    assert.ok(pages < 400, 'pagination must make progress');
  } while (cursor);
  assert.equal(records.length, totalRecords);
  return { records, pages, bytes, first };
}

function analysisFromPages(fixture, content) {
  const [header, ...emails] = content.records;
  const analysis = { ...header.analysis_scaffold, summary: '合成日报分析',
    messages: emails.map(item => ({ ...item.scaffold_message, facts: ['合成事实'], interpretation: '无需行动',
      action_state: 'none', knowledge_assessment: { decision: 'not_reusable', reason: '合成邮件' } })) };
  const shard_results = header.analysis_input.analysis_plan.shards.map(shard => ({
    shard_id: shard.shard_id, input_hash: shard.content_hash,
    message_ids: [...new Set(shard.parts.map(part => part.message_id))], summary: '分片分析完成',
  }));
  return { run_id: fixture.runId, analysis, shard_results };
}

test('analysis-read pages never carry a copyable read receipt', () => {
  const fixture = dailyFixture({ count: 2 });
  try {
    for (const section of ['content', 'evidence', 'handoff']) {
      const page = readPage(fixture, { section });
      assert.equal(page.status, 0, page.stderr);
      assert.equal(page.stdout.includes('"read_receipt"'), false, `${section} page must not expose read_receipt`);
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('handoff and content keep their own default byte budgets', () => {
  const fixture = dailyFixture({ count: 6, long: true });
  try {
    const handoffDefault = pageStats(fixture, 'handoff');
    const handoffExplicit = pageStats(fixture, 'handoff', 32768);
    assert.equal(handoffDefault.pages, handoffExplicit.pages);
    assert.ok(Math.abs(handoffDefault.first - handoffExplicit.first) <= 8,
      `handoff first-page byte budget drifted: ${handoffDefault.first} vs ${handoffExplicit.first}`);
    const contentDefault = pageStats(fixture, 'content');
    const contentExplicit = pageStats(fixture, 'content', 16384);
    assert.equal(contentDefault.pages, contentExplicit.pages);
    assert.ok(Math.abs(contentDefault.first - contentExplicit.first) <= 8,
      `content first-page byte budget drifted: ${contentDefault.first} vs ${contentExplicit.first}`);
    assert.ok(handoffDefault.pages < contentDefault.pages, 'handoff must need fewer pages than content');
  } finally {
    cleanupFixture(fixture);
  }
});

test('bounded CLI pages preserve multilingual messages, scaffold and on-demand evidence', () => {
  const fixture = dailyFixture({ count: 4, long: true });
  try {
    const protectedFiles = ['mail.db', 'agent-briefing.json', 'agent-analysis-input.json',
      'agent-analysis-scaffold.json', 'agent-analysis-context.json', 'agent-analysis-context-pages.json'];
    const before = protectedFiles.map(file => readFileSync(join(fixture.data, file)));
    assert.equal(fixture.daily.data.report_date, date);
    assert.equal(fixture.daily.next_action.analysis_read, 'pipeline analysis-read');
    const content = collect(fixture, 'content', 3072);
    assert.equal(content.summary.counts.total, 4);
    assert.equal(content.summary.pipeline, 'daily');
    assert.equal(content.summary.empty, false);
    assert.deepEqual(content.summary.cursor, fixture.input.cursor);
    assert.equal(content.summary.context_fingerprint, fixture.input.context_fingerprint);
    assert.ok(content.pages > 2);
    assert.deepEqual(content.records.map(x => x.kind), ['header', 'email', 'email', 'email', 'email']);
    const header = content.records[0];
    assert.equal(header.analysis_input.analysis_plan.state, fixture.input.analysis_plan.state);
    const records = content.records.slice(1);
    assert.deepEqual(records.map(x => x.email.message_id), fixture.input.emails.map(x => x.message_id));
    for (const [i, record] of records.entries()) {
      const { attachments, ...withoutAttachments } = fixture.input.emails[i];
      assert.deepEqual({ ...record.email, attachments: undefined }, { ...withoutAttachments, attachments: undefined });
      assert.deepEqual(record.email.attachments, attachments.map(({ source_ref, ...rest }) => rest));
      assert.deepEqual(record.scaffold_message, fixture.scaffold.messages[i]);
    }
    const evidence = collect(fixture, 'evidence', 3072);
    assert.deepEqual(evidence.records.map(x => x.evidence), fixture.input.evidence_refs);
    assert.ok(evidence.records.some(x => x.evidence.attachment_id));
    assert.deepEqual(protectedFiles.map(file => readFileSync(join(fixture.data, file))), before);
    const submitted = command(fixture, ['pipeline', 'analysis-submit', '--input', '-'], analysisFromPages(fixture, content));
    assert.equal(submitted.envelope.code, 'PIPELINE_ANALYSIS_ACCEPTED', submitted.stdout);
  } finally { cleanupFixture(fixture); }
});

test('sharded transport removes duplicated text while preserving the original shard plan', () => {
  const fixture = dailyFixture({ count: 16, long: true });
  try {
    assert.equal(fixture.input.analysis_plan.state, 'sharded');
    assert.equal(readPage(fixture, { section: 'handoff' }).envelope.code, 'ANALYSIS_HANDOFF_REQUIRES_CONTENT');
    const content = collect(fixture, 'content', 8192);
    const header = content.records[0];
    const emails = content.records.slice(1).map(x => x.email);
    const actual = header.analysis_input.analysis_plan;
    const expected = fixture.input.analysis_plan;
    assert.deepEqual(actual, { ...expected, shards: expected.shards.map(shard => ({ ...shard,
      parts: shard.parts.map(({ text, ...part }) => part) })) });
    for (const [i, shard] of actual.shards.entries()) {
      assert.equal(shard.content_hash, expected.shards[i].content_hash);
      for (const [j, part] of shard.parts.entries()) {
        assert.equal(Object.hasOwn(part, 'text'), false);
        assert.equal(Array.from(emails[part.global_index].text).slice(part.start, part.end).join(''), expected.shards[i].parts[j].text);
      }
    }
    const request = analysisFromPages(fixture, content);
    const invalid = { ...request, shard_results: request.shard_results.map((shard, index) =>
      index ? shard : { ...shard, input_hash: 'sha256:invalid' }) };
    assert.equal(command(fixture, ['pipeline', 'analysis-submit', '--input', '-'], invalid).envelope.code, 'INVALID_ARGUMENT');
    const submitted = command(fixture, ['pipeline', 'analysis-submit', '--input', '-'], request);
    assert.equal(submitted.envelope.code, 'PIPELINE_ANALYSIS_ACCEPTED', submitted.stdout);
  } finally { cleanupFixture(fixture); }
});

test('16-mail handoff transfers whole records and submits only semantic decisions', t => {
  const fixture = dailyFixture({ count: 16 });
  try {
    const maxBytes = 8800;
    const content = collect(fixture, 'content', maxBytes);
    const first = readPage(fixture, { section: 'handoff', max_bytes: maxBytes });
    assert.equal(first.status, 0, first.stdout);
    const summary = first.envelope.data.summary;
    assert.equal(summary.analysis_plan, 'single');
    assert.equal(summary.counts.total, 16);
    assert.equal(summary.identities_verified, true);
    const records = [];
    let response = first;
    let pages = 0;
    let bytes = 0;
    for (;;) {
      const { data } = response.envelope;
      const pageBytes = Buffer.byteLength(response.stdout);
      assert.equal(response.status, 0, response.stdout);
      assert.ok(pageBytes <= maxBytes);
      assert.ok(Number.isInteger(data.read_ms) && data.read_ms >= 0);
      assert.ok(data.records.length > 0);
      assert.equal(data.total_records, 17);
      assert.equal(data.has_more, Boolean(data.next_cursor));
      assert.equal(data.fingerprint, first.envelope.data.fingerprint);
      assert.doesNotMatch(response.stdout, /"(?:fragments|source_ref|run_source_ref|seal|scaffold_message|to_list|cc_list|api_mid)":/);
      records.push(...data.records);
      pages += 1;
      bytes += pageBytes;
      if (!data.next_cursor) break;
      assert.ok(pages < 17, 'the cursor must advance');
      response = readPage(fixture, { section: 'handoff', max_bytes: maxBytes, cursor: data.next_cursor });
    }
    const [header, ...emails] = records;
    assert.equal(header.kind, 'header');
    assert.equal(header.analysis_plan.required_shards, 1);
    assert.deepEqual(emails.map(({ index, email }) => [index, email.mail_index, email.message_id, email.level, email.subject, email.text]),
      fixture.input.emails.map((email, index) => [index, email.mail_index, email.message_id, email.level, email.subject, email.text]));
    assert.ok(bytes < content.bytes);
    assert.ok(pages < content.pages);
    t.diagnostic(`same ${maxBytes}-byte budget: content ${content.pages} pages / ${content.bytes} bytes; handoff ${pages} pages / ${bytes} bytes`);

    const { analysis } = analysisFromPages(fixture, content);
    const { summary: report, connections, actions, knowledge_proposals, context_fingerprint } = analysis;
    const semantic = { summary: report, connections, actions, knowledge_proposals, context_fingerprint,
      messages: analysis.messages.map(({ message_id, subject, level, ...decision }) => decision) };
    const submit = (fields) => command(fixture, ['pipeline', 'analysis-submit', '--input', '-'], { run_id:fixture.runId, ...fields });
    assert.equal(submit({ analysis, semantic }).envelope.code, 'INVALID_ARGUMENT');
    assert.equal(submit({ semantic: { ...semantic, context_fingerprint: 'sha256:invalid' } }).envelope.code, 'ANALYSIS_IDENTITY_MISMATCH');
    assert.equal(submit({ semantic: { ...semantic, messages: [...semantic.messages].reverse() } }).envelope.code, 'ANALYSIS_IDENTITY_MISMATCH');
    const submitted = submit({ semantic });
    assert.equal(submitted.envelope.code, 'PIPELINE_ANALYSIS_ACCEPTED', submitted.stdout);
    assert.ok(Number.isInteger(submitted.envelope.data.submit_ms) && submitted.envelope.data.submit_ms >= 0);
    assert.deepEqual(JSON.parse(readFileSync(join(fixture.data, 'agent-analysis.json'), 'utf8')), analysis);
  } finally { cleanupFixture(fixture); }
});

test('compact handoff projection needs strictly fewer pages for the same long fixture', t => {
  const fixture = dailyFixture({ count: 12, long: true, recipients: recipientPlan });
  try {
    assert.equal(fixture.input.analysis_plan.state, 'single');
    const full = collectHandoff(fixture);
    const compact = collectHandoff(fixture, { projection: 'compact' });
    assert.ok(full.pages > 1, `the full handoff must need more than one page, got ${full.pages}`);
    assert.ok(compact.pages < full.pages,
      `compact must need fewer pages: compact ${compact.pages}, full ${full.pages}`);
    assert.ok(compact.bytes < full.bytes, `compact ${compact.bytes} bytes must be smaller than full ${full.bytes}`);
    // The caller can tell which view it received.
    assert.equal(compact.first.envelope.data.projection, 'compact');
    assert.equal(compact.first.envelope.data.summary.projection, 'compact');
    assert.equal(Object.hasOwn(full.first.envelope.data, 'projection'), false);
    assert.equal(Object.hasOwn(full.first.envelope.data.summary, 'projection'), false);
    // Indexes, record count and the terminal state are the projection-independent facts.
    const emailIndexes = records => records.filter(record => record.kind === 'email')
      .map(record => record.index);
    const indexes = fixture.input.emails.map((unused, index) => index);
    assert.deepEqual(emailIndexes(compact.records), indexes);
    assert.deepEqual(emailIndexes(full.records), indexes);
    assert.deepEqual(compact.records.map(record => record.kind),
      ['header', ...fixture.input.emails.map(() => 'email')]);
    assert.deepEqual(full.records.map(record => record.kind),
      ['header', ...fixture.input.emails.map(() => 'email')]);
    assert.deepEqual(compact.first.envelope.data.summary.counts, full.first.envelope.data.summary.counts);
    assert.equal(compact.first.envelope.data.summary.identities_verified, true);
    // The cursor binds run, snapshot, section and position — not the projection.
    const token = full.first.envelope.data.next_cursor;
    assert.ok(token, 'the full view must leave a cursor');
    const resumed = readPage(fixture, { section: 'handoff', projection: 'compact', cursor: token });
    assert.equal(resumed.status, 0, resumed.stdout);
    assert.equal(resumed.envelope.data.projection, 'compact');
    assert.equal(resumed.envelope.data.records[0].kind, 'email');
    assert.equal(resumed.envelope.data.records[0].index, full.first.envelope.data.records.length - 1);
    assert.equal(resumed.envelope.data.fingerprint, full.first.envelope.data.fingerprint);
    t.diagnostic(`same long fixture: full ${full.pages} pages / ${full.bytes} bytes; `
      + `compact ${compact.pages} pages / ${compact.bytes} bytes; first page ${compact.first.envelope.data.records.length} records`);
  } finally { cleanupFixture(fixture); }
});

test('15-mail handoff stays within 2 full pages and 1 compact page under default 32 KiB budget', t => {
  // Plan §7 acceptance matrix: 15-mail handoff fits in <=2 full pages and 1 compact page
  // under the default 32 KiB budget, with every page parseable and all 15 emails intact.
  const fixture = dailyFixture({ count: 15, repeats: 95, recipients: recipientPlan });
  try {
    assert.equal(fixture.input.analysis_plan.state, 'single');
    const full = collectHandoff(fixture);
    const compact = collectHandoff(fixture, { projection: 'compact' });
    assert.equal(full.records.length, 16, 'header plus 15 emails');
    assert.equal(compact.records.length, 16, 'header plus 15 emails');
    assert.ok(full.pages >= 2 && full.pages <= 2,
      `15-mail full handoff must fit in 2 pages under 32 KiB budget, got ${full.pages}`);
    assert.equal(compact.pages, 1,
      `15-mail compact handoff must fit in 1 page under 32 KiB budget, got ${compact.pages}`);
    assert.equal(compact.first.envelope.data.has_more, false);
    assert.equal(compact.first.envelope.data.next_cursor, null);
    assert.ok(compact.bytes <= 32768, `compact page exceeded 32 KiB budget: ${compact.bytes}`);
    t.diagnostic(`15-mail fixture: full ${full.pages} pages / ${full.bytes} bytes; compact ${compact.pages} page / ${compact.bytes} bytes`);
  } finally { cleanupFixture(fixture); }
});

test('compact handoff records describe truncated text and aggregated recipients', () => {
  const fixture = dailyFixture({ count: 2, long: true, recipients: recipientPlan });
  try {
    const compact = collectHandoff(fixture, { projection: 'compact' });
    const full = collectHandoff(fixture);
    const [header, ...records] = compact.records;
    assert.equal(header.kind, 'header');
    assert.equal(records.length, 2);
    const fullEmails = full.records.filter(record => record.kind === 'email');
    for (const [index, record] of records.entries()) {
      const source = fixture.input.emails[index];
      const chars = Array.from(source.text);
      assert.ok(chars.length > 800);
      assert.equal(record.email.text_chars, chars.length);
      assert.equal(record.email.preview_start, 0);
      assert.equal(record.email.preview_end, Array.from(record.email.text).length);
      assert.equal(record.email.next_offset, record.email.preview_end);
      assert.equal(record.email.text, chars.slice(0, 800).join(''));
      assert.equal(Array.from(record.email.text).length, 800);
      assert.equal(record.email.text_truncated, true);
      assert.doesNotMatch(record.email.text, /\uFFFD/);
      // Identity fields are copied, not projected.
      for (const field of ['mail_index', 'message_id', 'level', 'subject', 'date', 'from',
        'thread_id', 'thread_size', 'replied_by_me', 'deadlines', 'analysis_hints']) {
        assert.deepEqual(record.email[field], fullEmails[index].email[field], field);
      }
      // Recipient arrays and joined strings are replaced by aggregates.
      for (const field of ['to', 'cc', 'to_list', 'cc_list']) {
        assert.equal(Object.hasOwn(record.email, field), false, field);
      }
      const toList = source.to_list;
      const ccList = source.cc_list;
      assert.equal(record.email.to_count, toList.length);
      assert.equal(record.email.cc_count, ccList.length);
      assert.equal(record.email.principal_in_to, toList.includes('me@example.test'));
      assert.deepEqual(record.email.to_preview, toList.slice(0, 3));
      assert.deepEqual(record.email.cc_preview, ccList.slice(0, 3));
    }
    assert.equal(records[0].email.principal_in_to, true);
    assert.equal(records[1].email.principal_in_to, false);
    assert.equal(records[0].email.to_count, 4);
    assert.equal(records[1].email.to_count, 4);
    assert.equal(records[0].email.cc_count, 2);
    const [firstEmail] = records;
    const [sourceAttachment] = fixture.input.emails[0].attachments;
    assert.deepEqual(firstEmail.email.attachments, [{
      attachment_id: sourceAttachment.attachment_id,
      filename: sourceAttachment.filename,
      mime_type: sourceAttachment.media_type,
      size: sourceAttachment.size,
      availability: sourceAttachment.availability,
      read_mode: sourceAttachment.read_mode,
    }]);
    assert.ok(Object.keys(fullEmails[0].email.attachments[0]).includes('read_mode'));
    assert.ok(Object.keys(fullEmails[0].email.attachments[0]).includes('content_hash'));
  } finally { cleanupFixture(fixture); }

  // A body shorter than the compact budget is copied unchanged and stays unflagged.
  const short = dailyFixture({ count: 1, repeats: 4, recipients: recipientPlan });
  try {
    const page = readPage(short, { section: 'handoff', projection: 'compact' });
    assert.equal(page.status, 0, page.stdout);
    const record = page.envelope.data.records[1];
    assert.equal(record.email.text, short.input.emails[0].text);
    assert.equal(record.email.text_chars, Array.from(short.input.emails[0].text).length);
    assert.ok(record.email.text_chars < 800);
    assert.equal(record.email.text_truncated, short.input.emails[0].text_truncated);
    assert.equal(record.email.to_count, 4);
    assert.equal(record.email.principal_in_to, true);
  } finally { cleanupFixture(short); }
});

test('omitting projection keeps the full view byte-identical', () => {
  const empty = dailyFixture({ count: 0 });
  try {
    for (const section of ['content', 'evidence']) {
      const omitted = readPage(empty, { section });
      const explicit = readPage(empty, { section, projection: 'full' });
      assert.equal(omitted.status, 0, omitted.stdout);
      // A terminal page carries no cursor or timing field, so the whole envelope
      // must match byte for byte.
      assert.equal(explicit.stdout, omitted.stdout);
    }
  } finally { cleanupFixture(empty); }

  const fixture = dailyFixture({ count: 3, long: true });
  try {
    const pagesOf = request => {
      const pages = [];
      let cursor = null;
      do {
        const result = readPage(fixture, { ...request, ...(cursor ? { cursor } : {}) });
        assert.equal(result.status, 0, result.stdout);
        cursor = result.envelope.data.next_cursor;
        pages.push(result.stdout);
      } while (cursor);
      return pages;
    };
    // read_ms and the cursor expiry are run clocks, not projection output.
    const withoutClocks = pages => pages.map(stdout => {
      const value = JSON.parse(stdout);
      delete value.data.read_ms;
      delete value.data.next_cursor;
      return JSON.stringify(value);
    });
    const cursorPayload = stdout => {
      const { next_cursor: token } = JSON.parse(stdout).data;
      if (!token) return null;
      const body = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
      delete body.expires_at;
      return body;
    };
    for (const request of [{ section: 'content', max_bytes: 4096 }, { section: 'content' },
      { section: 'evidence', max_bytes: 4096 }, { section: 'handoff', max_bytes: 16384 },
      { section: 'handoff' }]) {
      const omitted = pagesOf(request);
      const explicit = pagesOf({ ...request, projection: 'full' });
      assert.equal(explicit.length, omitted.length, JSON.stringify(request));
      assert.deepEqual(withoutClocks(explicit), withoutClocks(omitted), JSON.stringify(request));
      assert.deepEqual(explicit.map(cursorPayload), omitted.map(cursorPayload), JSON.stringify(request));
      if (request.section === 'content' && request.max_bytes === 4096) {
        assert.ok(omitted.length > 2, 'the comparison must cover continuation pages');
      }
    }
  } finally { cleanupFixture(fixture); }
});

test('compact projection is rejected outside the handoff section', () => {
  const fixture = dailyFixture({ count: 2, long: true });
  try {
    for (const section of ['content', 'evidence']) {
      const result = readPage(fixture, { section, projection: 'compact' });
      assert.equal(result.envelope.code, 'INVALID_ARGUMENT', result.stdout);
      assert.equal(result.envelope.side_effects.local_write, false);
      assert.equal(result.envelope.side_effects.local_read, true);
    }
    // The rejection must not replace the handoff path it does support.
    const handoff = readPage(fixture, { section: 'handoff', projection: 'compact' });
    assert.equal(handoff.status, 0, handoff.stdout);
    assert.equal(handoff.envelope.data.section, 'handoff');
  } finally { cleanupFixture(fixture); }
});

test('retrying the same cursor with a smaller budget resumes the missing range', () => {
  const fixture = dailyFixture({ count: 3, long: true });
  try {
    const first = readPage(fixture, { max_bytes: 4096 });
    assert.equal(first.status, 0, first.stdout);
    const cursor = first.envelope.data.next_cursor;
    assert.ok(cursor);
    const lost = readPage(fixture, { cursor, max_bytes: 8192 });
    const retry = readPage(fixture, { cursor, max_bytes: 3072 });
    assert.equal(lost.status, 0, lost.stdout);
    assert.equal(retry.status, 0, retry.stdout);
    assert.ok(Buffer.byteLength(retry.stdout) <= 3072);
    assert.equal(retry.envelope.data.fragments[0].record_index, lost.envelope.data.fragments[0].record_index);
    assert.equal(retry.envelope.data.fragments[0].start, lost.envelope.data.fragments[0].start);
    const fragments = [...first.envelope.data.fragments, ...retry.envelope.data.fragments];
    let next = retry.envelope.data.next_cursor;
    while (next) {
      const continuation = readPage(fixture, { cursor: next, max_bytes: 3072 });
      assert.equal(continuation.status, 0, continuation.stdout);
      fragments.push(...continuation.envelope.data.fragments);
      next = continuation.envelope.data.next_cursor;
    }
    const reconstructed = new Map();
    for (const fragment of fragments) {
      const record = reconstructed.get(fragment.record_index) ?? { text: '', end: 0 };
      assert.equal(fragment.start, record.end);
      record.text += fragment.json;
      record.end = fragment.end;
      reconstructed.set(fragment.record_index, record);
    }
    const messages = [...reconstructed.values()].map(record => JSON.parse(record.text))
      .filter(record => record.kind === 'email').map(record => record.email.message_id);
    assert.deepEqual(messages, fixture.input.emails.map(email => email.message_id));
    const tiny = readPage(fixture, { cursor, max_bytes: 512 });
    assert.equal(tiny.envelope.code, 'PAGE_BUDGET_TOO_SMALL');
  } finally { cleanupFixture(fixture); }
});

test('changed artifacts, run identity, cursor state and expired tokens are rejected', () => {
  const fixture = dailyFixture({ count: 3, long: true });
  try {
    const first = readPage(fixture, { max_bytes: 3072 });
    const token = first.envelope.data.next_cursor;
    assert.ok(token);
    assert.notEqual(readPage(fixture, { run_id: 'other-run' }).status, 0);
    assert.equal(readPage(fixture, { report_date: '2026-08-26' }).envelope.code, 'ANALYSIS_INPUT_MISMATCH');
    assert.equal(readPage(fixture, { section: 'evidence', cursor: token }).envelope.code, 'CURSOR_STALE');
    const [body] = token.split('.');
    assert.equal(readPage(fixture, { cursor: `${token}x` }).envelope.code, 'INVALID_ARGUMENT');
    const expired = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    expired.expires_at = 1;
    const expiredBody = Buffer.from(JSON.stringify(expired)).toString('base64url');
    const key = readFileSync(join(fixture.data, 'workspace', 'cache', 'knowledge-signing-key'), 'utf8');
    const signature = createHmac('sha256', key).update(`daily-input-page-v1\0${expiredBody}`).digest('base64url');
    assert.equal(readPage(fixture, { cursor: `${expiredBody}.${signature}` }).envelope.code, 'CURSOR_EXPIRED');
    const path = join(fixture.data, 'agent-analysis-input.json');
    const original = readFileSync(path, 'utf8');
    writeFileSync(path, `${original}\n`);
    assert.equal(readPage(fixture, { cursor: token }).envelope.code, 'CURSOR_STALE');
    writeFileSync(path, original);
    const changed = JSON.parse(original);
    changed.emails[0].subject = 'mismatched identity';
    writeFileSync(path, JSON.stringify(changed));
    assert.equal(readPage(fixture, {}).envelope.code, 'ANALYSIS_INPUT_MISMATCH');
    writeFileSync(path, original);
    const db = createDatabase(join(fixture.data, 'mail.db'));
    db.prepare("UPDATE pipeline_cursors SET committed_index=committed_index+1 WHERE pipeline='daily'").run();
    db.close();
    assert.equal(readPage(fixture, { cursor: token }).envelope.code, 'CURSOR_STALE');
  } finally { cleanupFixture(fixture); }
});

test('a valid signed cursor cannot be used for another committed run', () => {
  const first = dailyFixture({ count: 2, long: true });
  let second;
  try {
    const token = readPage(first, { max_bytes: 3072 }).envelope.data.next_cursor;
    assert.ok(token);
    const key = readFileSync(join(first.data, 'workspace', 'cache', 'knowledge-signing-key'), 'utf8');
    second = dailyFixture({ count: 2, long: true, signingKey: key });
    assert.notEqual(first.runId, second.runId);
    assert.equal(readPage(second, { cursor: token }).envelope.code, 'CURSOR_STALE');
  } finally { cleanupFixture(first); cleanupFixture(second); }
});

test('preflight rejects identity or context mismatches and detects replaced snapshot files', () => {
  const fixture = dailyFixture({ count: 3 });
  try {
    const first = readPage(fixture, { max_bytes: 3072 });
    const token = first.envelope.data.next_cursor;
    assert.ok(token);
    const files = [
      ['agent-briefing.json', value => { value.emails[0].level = 'P2'; }],
      ['agent-analysis-input.json', value => { value.emails[0].mail_index += 1; }],
      ['agent-analysis-scaffold.json', value => { value.messages[0].subject = 'changed'; }],
      ['agent-analysis-context.json', value => { value.fingerprint = 'sha256:invalid'; }],
      ['agent-analysis-context-pages.json', value => { value.run_id = 'another-run'; }],
    ];
    for (const [name, mutate] of files) {
      const path = join(fixture.data, name), original = readFileSync(path, 'utf8');
      const changed = JSON.parse(original);
      mutate(changed);
      writeFileSync(path, JSON.stringify(changed));
      assert.notEqual(readPage(fixture, {}).status, 0, name);
      writeFileSync(path, `${original}\n`);
      assert.equal(readPage(fixture, { cursor: token }).envelope.code, 'CURSOR_STALE', name);
      writeFileSync(path, original);
    }
    const db = createDatabase(join(fixture.data, 'mail.db'));
    db.prepare("UPDATE pipeline_cursors SET committed_index=0 WHERE pipeline='daily'").run();
    db.close();
    assert.equal(readPage(fixture, {}).envelope.code, 'ANALYSIS_INPUT_MISMATCH');
  } finally { cleanupFixture(fixture); }
});

test('empty committed windows return an explicit terminal page', () => {
  const fixture = dailyFixture({ count: 0 });
  try {
    const result = readPage(fixture, { max_bytes: 4096 });
    assert.equal(result.status, 0, result.stdout);
    assert.equal(result.envelope.data.summary.counts.total, 0);
    assert.equal(result.envelope.data.summary.empty, true);
    assert.deepEqual(result.envelope.data.fragments, []);
    assert.equal(result.envelope.data.has_more, false);
    assert.equal(result.envelope.data.next_cursor, null);
    assert.ok(Buffer.byteLength(result.stdout) <= 4096);
  } finally { cleanupFixture(fixture); }
});

test('legacy v1 input can be read without changing its original analysis contract', () => {
  const fixture = dailyFixture({ count: 2 });
  try {
    const briefingPath = join(fixture.data, 'agent-briefing.json');
    const briefing = JSON.parse(readFileSync(briefingPath, 'utf8'));
    delete briefing.analysis_contract;
    const pack = buildDailyAnalysisPack(briefing);
    const scaffold = buildAnalysisScaffold(briefing);
    writeFileSync(briefingPath, JSON.stringify(briefing));
    writeFileSync(join(fixture.data, 'agent-analysis-input.json'), JSON.stringify(pack));
    writeFileSync(join(fixture.data, 'agent-analysis-scaffold.json'), JSON.stringify(scaffold));
    const content = collect(fixture, 'content', 4096);
    assert.equal(content.records[0].analysis_input.schema_version, 1);
    assert.equal(content.records[0].analysis_scaffold.schema_version, 1);
    assert.deepEqual(content.records.slice(1).map(item => item.email.message_id),
      pack.emails.map(email => email.message_id));
    const keyPath = join(fixture.data, 'workspace', 'cache', 'knowledge-signing-key');
    unlinkSync(keyPath);
    const unavailable = readPage(fixture, { max_bytes: 3072 });
    assert.equal(unavailable.envelope.code, 'INDEX_UNAVAILABLE');
    assert.equal(unavailable.envelope.side_effects.local_write, false);
    assert.equal(JSON.parse(readFileSync(briefingPath, 'utf8')).run_id, fixture.runId);
  } finally { cleanupFixture(fixture); }
});
