import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { paths as defaultPaths } from '../paths.js';
import { createRuntimeSigner } from '../knowledge/runtime.js';
import { createLocalCliPrincipal } from '../knowledge/policy.js';
import { verifyDailyContext } from './daily-analysis-context.js';
import { validateDailyEvidenceFreshness, verifySubmittedEvidence } from './daily-analysis-submission.js';
import { openReadOnlyDb } from '../db/read-only.js';
import { evidenceHash } from './daily-source-context.js';

export function loadDeclaredAnalysisContext({paths=defaultPaths,runId,principal=createLocalCliPrincipal(),analysis,briefing,signer=null,verifyLocalSources=false}={}) {
  if(analysis?.schema_version!==2)return {};
  signer??=createRuntimeSigner({keyPath:join(paths.workspaceCache,'knowledge-signing-key')});
  const read=path=>JSON.parse(readFileSync(path,'utf8'));
  const context=read(paths.analysisContext),pages=read(paths.analysisContextPages),evidence=read(paths.analysisEvidence);
  if(runId!==briefing.run_id||context.run_id!==runId||evidence.run_id!==runId)throw invalid('Analysis context run mismatch');
  verifyDailyContext({context,pages,principal,signer,briefing});
  verifySubmittedEvidence({analysis,briefing,context,evidence,signer});
  const localRefs=evidence.refs.filter(ref=>ref.source_observation?.kind==='local_parse').map(ref=>ref.ref_id);
  if(verifyLocalSources&&localRefs.length){
    if(!paths.db||!paths.attachments)throw invalid('Local source verification paths are unavailable');
    const db=openReadOnlyDb(paths.db);
    try{validateDailyEvidenceFreshness({db,evidence,refIds:localRefs,root:paths.attachments});}
    finally{db.close();}
  }
  return {context,evidence};
}

export function assertManifestAnalysis(manifest,analysis,{context,evidence}={}){
  if(analysis.schema_version===2&&(manifest.analysis_contract!=='agent-analysis-v2'||manifest.analysis_hash!==evidenceHash(analysis)
    ||manifest.context_fingerprint!==context?.fingerprint||manifest.evidence_hash!==evidenceHash(evidence)))throw invalid('Artifact manifest analysis binding mismatch');
}

export const ARTIFACT_MANIFEST_SCHEMA_VERSION = 1;

function invalid(message) {
  const error = new Error(message);
  error.code = "ARTIFACT_MANIFEST_INVALID";
  return error;
}

function isSafeMarkdownFilename(value) {
  return typeof value === "string"
    && /^\d{8}-[^/\\\0]+\.md$/.test(value)
    && value !== "."
    && value !== "..";
}

function isNonNegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

export function buildArtifactManifest({
  briefing,
  analysis,
  context,
  evidence,
  markdownFilename = null,
  hasFeishu = false,
  generatedAt = new Date().toISOString(),
} = {}) {
  if (!briefing?.run_id || !analysis?.run_id || briefing.run_id !== analysis.run_id) {
    throw invalid("Artifact manifest requires matching briefing and analysis run_id");
  }
  const markdown = markdownFilename == null ? [] : [markdownFilename];
  if (!markdown.every(isSafeMarkdownFilename)) {
    throw invalid("Artifact manifest contains an unsafe Markdown filename");
  }
  return {
    schema_version: ARTIFACT_MANIFEST_SCHEMA_VERSION,
    pipeline: briefing.pipeline,
    source: "agent-analysis",
    run_id: briefing.run_id,
    generated_at: generatedAt,
    cursor: briefing.cursor,
    counts: analysis.counts,
    analysis_contract:analysis.schema_version===2?'agent-analysis-v2':'agent-analysis-v1',
    analysis_hash:evidenceHash(analysis),
    ...(analysis.schema_version===2?{context_fingerprint:context?.fingerprint,evidence_hash:evidenceHash(evidence)}:{}),
    files: {
      markdown,
      feishu_card: Boolean(hasFeishu),
      action_items: true,
    },
  };
}

export function validateArtifactManifest(manifest) {
  const errors = [];
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    errors.push("manifest must be an object");
    return { valid: false, errors };
  }
  if (manifest.schema_version !== ARTIFACT_MANIFEST_SCHEMA_VERSION) errors.push("schema_version must be 1");
  if (!['patrol', 'daily'].includes(manifest.pipeline)) errors.push("pipeline must be patrol or daily");
  if (manifest.source !== "agent-analysis") errors.push("source must be agent-analysis");
  if (typeof manifest.run_id !== "string" || manifest.run_id.trim() === "") errors.push("run_id is required");
  if (typeof manifest.generated_at !== "string" || !Number.isFinite(Date.parse(manifest.generated_at))) {
    errors.push("generated_at must be a valid timestamp");
  }
  if (!manifest.cursor || !isNonNegativeInteger(manifest.cursor.start_exclusive)
    || !isNonNegativeInteger(manifest.cursor.end_inclusive)
    || manifest.cursor.committed !== true) {
    errors.push("cursor must be a committed non-negative window");
  }
  if (!manifest.counts || !isNonNegativeInteger(manifest.counts.total)
    || !isNonNegativeInteger(manifest.counts.p0)
    || !isNonNegativeInteger(manifest.counts.p1)
    || !isNonNegativeInteger(manifest.counts.p2)) {
    errors.push("counts must contain non-negative total/p0/p1/p2 integers");
  }
  if (!manifest.files || !Array.isArray(manifest.files.markdown)
    || !manifest.files.markdown.every(isSafeMarkdownFilename)) {
    errors.push("files.markdown must contain safe Markdown filenames");
  }
  if (typeof manifest.files?.feishu_card !== "boolean") errors.push("files.feishu_card must be boolean");
  if (manifest.files?.action_items !== true) errors.push("files.action_items must be true");
  return { valid: errors.length === 0, errors };
}

export function assertArtifactManifest(manifest) {
  const result = validateArtifactManifest(manifest);
  if (!result.valid) throw invalid(`Invalid artifact manifest: ${result.errors.join("; ")}`);
  return manifest;
}

export function readArtifactManifest(manifestPath) {
  if (!manifestPath || !existsSync(manifestPath)) return null;
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw invalid(`Artifact manifest is invalid: ${error.message}`);
  }
  return assertArtifactManifest(manifest);
}

/** A global manifest is staged output only for its exact committed snapshot. */
export function currentDailyArtifactManifest(manifestPath, briefing) {
  if (!briefing?.run_id || briefing.cursor?.committed !== true
    || !Array.isArray(briefing.emails)) return null;
  let manifest;
  try { manifest = readArtifactManifest(manifestPath); } catch { return null; }
  if (!manifest || (briefing.analysis_contract === "agent-analysis-v2" && manifest.analysis_contract !== "agent-analysis-v2") || manifest.run_id !== briefing.run_id
    || manifest.pipeline !== briefing.pipeline
    || manifest.cursor.start_exclusive !== briefing.cursor.start_exclusive
    || manifest.cursor.end_inclusive !== briefing.cursor.end_inclusive) return null;
  const counts = { total: briefing.emails.length, p0: 0, p1: 0, p2: 0 };
  for (const email of briefing.emails) {
    if (!["P0", "P1", "P2"].includes(email.level)) return null;
    counts[email.level.toLowerCase()]++;
  }
  if (Object.keys(counts).some(key => counts[key] !== manifest.counts[key])) return null;
  return manifest;
}

export function markdownRunId(content) {
  const match = String(content || "").slice(0, 16 * 1024).match(
    /^---\s*\n[\s\S]*?^run_id:\s*([^\s]+)\s*$/m,
  );
  return match?.[1] || null;
}

export function listRunMarkdown({ directory, runId, filenames = null } = {}) {
  if (!directory || !runId || !existsSync(directory)) return [];
  const candidates = Array.isArray(filenames)
    ? filenames
    : readdirSync(directory).filter((filename) => filename.endsWith(".md"));
  return candidates
    .filter(isSafeMarkdownFilename)
    .filter((filename) => {
      try {
        return markdownRunId(readFileSync(join(directory, filename), "utf8")) === runId;
      } catch {
        return false;
      }
    })
    .sort();
}

export { isSafeMarkdownFilename };
