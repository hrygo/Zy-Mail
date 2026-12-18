#!/usr/bin/env node
/**
 * Build platform artifacts from one validated Agent semantic analysis.
 * This command never talks to Coremail or Feishu and never invents facts.
 */
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import { assertContract, validateAnalysisAgainstBriefing } from "../../src/contracts/index.js";
import { config } from "../../src/config.js";
import {
  atomicWriteJson,
  atomicWriteText,
  buildActionItems,
  buildFeishuEnvelope,
  buildMarkdownArtifact,
} from "../../src/artifacts/index.js";
import { assertArtifactConsistency } from "../../src/artifacts/consistency.js";
import { paths } from "../../src/paths.js";
import { closeDb, getDb, initSchema } from "../../src/db/index.js";
import { recordPipelineEvent } from "../../src/services/pipeline-telemetry.js";
import {
  buildArtifactManifest,
  markdownRunId,
  readArtifactManifest,
  loadDeclaredAnalysisContext,
} from "../../src/services/pipeline-artifacts.js";

const args = process.argv.slice(2);

function valueAfter(flag) {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : "";
}

function loadJson(path, label) {
  if (!existsSync(path)) throw new Error(`${label} is missing`);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(`${label} is invalid: ${error.message}`);
  }
}

function removePreviousRunMarkdown(outputDir, runId, keepFilename = null, knownFilenames = null) {
  if (!existsSync(outputDir)) return [];
  const removed = [];
  const candidates = Array.isArray(knownFilenames)
    ? knownFilenames
    : readdirSync(outputDir).filter((name) => name.endsWith(".md"));
  for (const filename of candidates) {
    if (filename === keepFilename) continue;
    const filePath = join(outputDir, filename);
    let content;
    try {
      content = readFileSync(filePath, "utf8");
    } catch (error) {
      throw new Error(`Cannot inspect staged Markdown ${filename}: ${error.message}`);
    }
    if (markdownRunId(content) !== runId) continue;
    try {
      unlinkSync(filePath);
      removed.push(filename);
    } catch (error) {
      throw new Error(`Cannot remove previous Markdown for run ${runId}: ${error.message}`);
    }
  }
  return removed;
}

export function buildArtifacts({
  briefingPath = paths.agentBrief,
  analysisPath = paths.agentAnalysis,
  outputDir = paths.obsidianOut,
  feishuPath = paths.feishuCard,
  actionItemsPath = paths.actionItems,
  artifactManifestPath = null,
  markdownEnabled = true,
  context,
  evidence,
} = {}) {
  const briefing = loadJson(briefingPath, "briefing-v2");
  const analysis = loadJson(analysisPath, "agent-analysis-v1");
  assertContract("briefing-v2", briefing);
  const options=analysis.schema_version===2&&!context?loadDeclaredAnalysisContext({analysis,briefing,runId:briefing.run_id,verifyLocalSources:true}):{context,evidence};
  validateAnalysisAgainstBriefing(analysis, briefing,options);

  // The Obsidian email digest is opt-in. With it disabled the run still
  // produces the Feishu envelope and action items, but no Markdown is built,
  // staged or archived.
  const markdown = markdownEnabled ? buildMarkdownArtifact({ briefing, analysis,...options }) : null;
  const feishu = buildFeishuEnvelope({ briefing, analysis,...options });
  const actionItems = buildActionItems({ briefing, analysis,...options });
  assertArtifactConsistency({
    briefing,
    analysis,
    ...options,
    markdown,
    feishu,
    actionItems,
    requireMarkdown: markdownEnabled,
  });

  if (markdown) atomicWriteText(join(outputDir, markdown.filename), markdown.markdown);
  let knownFilenames = null;
  if (artifactManifestPath && existsSync(artifactManifestPath)) {
    try {
      const previousManifest = readArtifactManifest(artifactManifestPath);
      if (previousManifest?.run_id === briefing.run_id) knownFilenames = previousManifest.files.markdown;
    } catch {
      // Fall back to the targeted frontmatter scan for a legacy/corrupt manifest.
    }
  }
  const removedMarkdown = removePreviousRunMarkdown(
    outputDir,
    briefing.run_id,
    markdown?.filename || null,
    knownFilenames,
  );
  if (feishu) atomicWriteJson(feishuPath, feishu);
  // Always replace the action-items artifact, including an empty array, so a
  // previous run can never leak stale actions into a new cursor window.
  atomicWriteJson(actionItemsPath, actionItems);
  if (artifactManifestPath) {
    atomicWriteJson(artifactManifestPath, buildArtifactManifest({
      briefing,
      analysis,
      ...options,
      markdownFilename: markdown?.filename || null,
      hasFeishu: Boolean(feishu),
    }));
  }
  return {
    run_id: briefing.run_id,
    pipeline: briefing.pipeline,
    counts: analysis.counts,
    markdown_enabled: markdownEnabled,
    markdown: markdown?.filename || null,
    feishu: Boolean(feishu),
    action_items: actionItems.reduce((total, entry) => total + entry.items.length, 0),
    removed_markdown: removedMarkdown,
    artifact_manifest: Boolean(artifactManifestPath),
  };
}

if (process.argv[1] && process.argv[1].endsWith("build-artifacts.js")) {
  try {
    const briefingPath = valueAfter("--briefing") || paths.agentBrief;
    const analysisPath = valueAfter("--analysis") || paths.agentAnalysis;
    const result = buildArtifacts({
      briefingPath,
      analysisPath,
      outputDir: valueAfter("--output-dir") || paths.obsidianOut,
      artifactManifestPath: valueAfter("--manifest") || paths.artifactManifest,
      markdownEnabled: config.dailyDigestEnabled,
    });
    try {
      const briefing = loadJson(briefingPath, "briefing-v2");
      const db = getDb();
      try {
        initSchema(db);
        recordPipelineEvent(db, {
          runId: result.run_id,
          eventName: "artifacts_built",
          inputCount: briefing.emails.length,
          attachmentCount: briefing.emails.reduce((total, email) => total + (email.attachments?.length || 0), 0),
          warningCount: Array.isArray(briefing.warnings) ? briefing.warnings.length : 0,
        });
      } finally {
        closeDb();
      }
    } catch (telemetryError) {
      console.error(`Artifact telemetry unavailable: ${telemetryError.message || String(telemetryError)}`);
    }
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(`Artifact build failed: ${error.message || String(error)}`);
    process.exitCode = 1;
  }
}
