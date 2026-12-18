import test from 'node:test';
import assert from 'node:assert/strict';

import { submissionFailureFields } from '../src/services/daily-submission-failure.js';

test('a failure before the first artifact write is a repairable validation stage', () => {
  const fields = submissionFailureFields({ businessWriteStarted: false, code: 'INVALID_ARGUMENT' });
  assert.deepEqual(fields, {
    failure_stage: 'validate', business_write_started: false, retryable_repair: true,
  });
});

test('a failure after the first artifact write is a write stage and not repairable', () => {
  const fields = submissionFailureFields({ businessWriteStarted: true, code: 'INVALID_ARGUMENT' });
  assert.equal(fields.failure_stage, 'write');
  assert.equal(fields.business_write_started, true);
  assert.equal(fields.retryable_repair, false);
  assert.equal(fields.validation_issues, undefined);
});

test('a non-repairable code at validation stage does not advertise a repair path', () => {
  const fields = submissionFailureFields({ businessWriteStarted: false, code: 'SOURCE_NOT_AVAILABLE' });
  assert.equal(fields.failure_stage, 'validate');
  assert.equal(fields.retryable_repair, false);
  assert.equal(fields.validation_issues, undefined);
});

test('schema issues are capped and only carried for a repairable failure', () => {
  const issues = Array.from({ length: 15 }, (_, index) => ({ path: `/messages/${index}/facts`, rule: 'required' }));
  const fields = submissionFailureFields({ businessWriteStarted: false, code: 'INVALID_ARGUMENT', issues });
  assert.equal(fields.validation_issues.length, 12);
  assert.equal(fields.validation_issues[0].path, '/messages/0/facts');
});
