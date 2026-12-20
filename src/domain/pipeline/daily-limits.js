/**
 * Pipeline domain limits and shared protocol constants for the daily workflow.
 *
 * Single source of truth: src/contracts/input-fields.js re-exports
 * DAILY_WORKFLOW_INPUT_LIMITS and src/services/daily-workflow-semantic.js
 * re-exports COORDINATE_LIMITS so adapters and legacy callers stay compatible.
 */
export const DAILY_WORKFLOW_INPUT_LIMITS = Object.freeze({
  windowMails: 40,
  maxMails: 1200,
  maxReadChars: 8000,
  maxResponseBytes: 65536,
});

export const COORDINATE_LIMITS = Object.freeze({
  defaultPacketBytes: 32768,
  maxPacketBytes: 65536,
  evidenceItemsPerRound: 12,
  evidenceRounds: 2,
  evidenceResponseBytes: 65536,
  evidenceChars: 8000,
  singlePassMaxMails: 12,
  mapBatchMaxMails: 10,
  mapBatchMaxChars: 16000,
});

export const DAILY_PAGE_BYTES = 16_384;
export const DAILY_HANDOFF_PAGE_BYTES = 32768;
export const DAILY_WORKFLOW_MAX_RECEIPTS = 8192;
export const DAILY_SEALED_STATES = Object.freeze(['analysis_ready', 'finishing', 'reconcile', 'finished']);

/** Stable daily protocol contracts shared by semantic packet wire helpers. */
export const SEMANTIC_PACKET_CONTRACT = 'daily-semantic-packet-v1';
export const SEMANTIC_DECISION_CONTRACT = 'daily-semantic-decision-v1';
export const SEMANTIC_PACKET_VERSION = 2;
