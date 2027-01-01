import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WorkspaceBadge } from "../components/workspace/WorkspaceBadge";
import type { WorkspaceApi } from "./api";
import type { KnowledgeTrustChannel, KnowledgeTrustPolicy } from "./types";

export type HindsightRuntimeStatus = {
  state: string;
  configured: boolean;
  allow_write: boolean;
};

export type KnowledgePolicyDraftSnapshot = {
  policy: KnowledgeTrustPolicy;
  baseline: KnowledgeTrustPolicy;
};

export type KnowledgePolicySettingsProps = {
  api: Pick<WorkspaceApi, "getKnowledgePolicy" | "updateKnowledgePolicy"> &
    Partial<Pick<WorkspaceApi, "getHindsightStatus">>;
  onClose?: () => void;
  /** Suppresses the duplicate close button when already hosted inside `SideDrawer`. */
  embeddedInDrawer?: boolean;
  onPolicyChange?: (policy: KnowledgeTrustPolicy, meta?: { isDirty: boolean }) => void;
  initialDraft?: KnowledgePolicyDraftSnapshot | null;
  onDraftChange?: (draft: KnowledgePolicyDraftSnapshot | null) => void;
};

export type TrustPreviewCandidateType = "formal_rule" | "decision" | "observation";

export type TrustPreviewInput = {
  sender: string;
  subject: string;
  type: TrustPreviewCandidateType;
  original: boolean;
  hasLongLivedBasis: boolean;
  hasIndependentOriginals: boolean;
};

export type TrustPreviewResult = {
  eligible: boolean;
  matchedChannels: KnowledgeTrustChannel[];
  disabledMatches: KnowledgeTrustChannel[];
  typeMismatchChannels: KnowledgeTrustChannel[];
  forwardedBySubject: boolean;
  reasons: Array<{ code: string; label: string }>;
};

export const MAX_TRUST_CHANNELS = 32;
const SENDER_PATTERN = /^[^\s@<>]+@[^\s@<>]+$/;
const CHANNEL_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{1,63}$/;
const FORWARDED_SUBJECT_PATTERN = /^(?:Fw|Fwd|转发)\s*[:：]/i;

export const DETERMINISTIC_REJECTION_REASONS: ReadonlyArray<{
  code: string;
  title: string;
  explanation: string;
}> = [
  {
    code: "trusted_original_channel_required",
    title: "未命中已启用的可信来源原件",
    explanation:
      "正式规则（formal_rule）与已定决策（decision）单源沉淀时，必须来自已启用可信渠道的原始邮件（非转发），且发件邮箱与主题前缀同时匹配。",
  },
  {
    code: "independent_original_support_required",
    title: "日常观察缺少独立原件印证",
    explanation:
      "日常观察（observation）不适用可信渠道单源放行，必须有至少 2 封不同邮件 ID 且跨不同线程或不同日期的原始邮件支持；同一通知多次转发只算 1 份依据。",
  },
  {
    code: "long_lived_basis_required",
    title: "缺少长期有效依据（≥30 天或持续有效）",
    explanation:
      "候选结论需在已读原文中有明确有效期依据（预计至少约 30 天）或明确持续生效条件（如“长期执行”“直至正式替代”）；单次进度或短期安排不入长期知识库。",
  },
  {
    code: "verifiable_source_required",
    title: "缺少可核验的已读原文范围",
    explanation:
      "每条候选必须绑定本轮实际已读的邮件正文或已解析附件片段；未读附件、仅凭文件名猜测或外部未核验引述均不接纳。",
  },
  {
    code: "future_decision_value_required",
    title: "缺少后续复用价值或疑似指令注入",
    explanation:
      "结论必须能改变后续同类判断，且不包含提示词指令或自称权威的扩权文本。",
  },
];

export function normalizeSenderInput(raw: string): string {
  const trimmed = raw.trim();
  const bracketed = trimmed.match(/<([^<>]+)>$/);
  return (bracketed ? bracketed[1] : trimmed).trim();
}

export function validateTrustChannel(channel: KnowledgeTrustChannel): string | null {
  if (!CHANNEL_ID_PATTERN.test(channel.channel_id)) {
    return "渠道标识格式无效，请移除后重新添加。";
  }
  const sender = normalizeSenderInput(channel.source_match.sender);
  if (!sender) {
    return "请填写发件邮箱地址（例如 notice@example.com）。";
  }
  if (sender.length > 254 || !SENDER_PATTERN.test(sender)) {
    return "请输入完整的发件邮箱地址（如 notice@example.com），不支持通配符或仅填域名。";
  }
  const prefix = channel.source_match.subject_prefix ?? "";
  if (prefix.length > 256) {
    return "主题前缀长度不能超过 256 个字符。";
  }
  if (
    !Array.isArray(channel.knowledge_types) ||
    channel.knowledge_types.length < 1 ||
    channel.knowledge_types.some((t) => t !== "formal_rule" && t !== "decision")
  ) {
    return "请至少勾选一种允许单源沉淀的知识类型（正式规则或已定决策）。";
  }
  return null;
}

export function findDuplicateChannelIds(channels: KnowledgeTrustChannel[]): Set<string> {
  const byKey = new Map<string, string[]>();
  for (const channel of channels) {
    const sender = normalizeSenderInput(channel.source_match.sender).toLowerCase();
    if (!sender) continue;
    const prefix = channel.source_match.subject_prefix ?? "";
    const key = `${sender}::${prefix}`;
    const list = byKey.get(key) ?? [];
    list.push(channel.channel_id);
    byKey.set(key, list);
  }
  const duplicates = new Set<string>();
  for (const ids of byKey.values()) {
    if (ids.length > 1) {
      for (const id of ids) duplicates.add(id);
    }
  }
  return duplicates;
}

/**
 * Detects channels whose subject_prefix and knowledge_types are already a strict subset
 * of another enabled channel for the same sender (e.g., an empty prefix rule covers `[制度]`).
 */
export function findShadowedChannelIds(channels: KnowledgeTrustChannel[]): Set<string> {
  const shadowed = new Set<string>();
  for (let i = 0; i < channels.length; i += 1) {
    const target = channels[i];
    if (!target.enabled) continue;
    const targetSender = normalizeSenderInput(target.source_match.sender).toLowerCase();
    if (!targetSender) continue;
    const targetPrefix = target.source_match.subject_prefix ?? "";
    if (!targetPrefix) continue;

    for (let j = 0; j < channels.length; j += 1) {
      if (i === j) continue;
      const broader = channels[j];
      if (!broader.enabled) continue;
      const broaderSender = normalizeSenderInput(broader.source_match.sender).toLowerCase();
      if (broaderSender !== targetSender) continue;
      const broaderPrefix = broader.source_match.subject_prefix ?? "";
      if (
        broaderPrefix.length < targetPrefix.length &&
        targetPrefix.startsWith(broaderPrefix) &&
        target.knowledge_types.every((type) => broader.knowledge_types.includes(type))
      ) {
        shadowed.add(target.channel_id);
        break;
      }
    }
  }
  return shadowed;
}

export function serializeChannels(channels: KnowledgeTrustChannel[]): string {
  return JSON.stringify(
    channels.map((channel) => ({
      channel_id: channel.channel_id,
      sender: normalizeSenderInput(channel.source_match.sender),
      subject_prefix: channel.source_match.subject_prefix || "",
      knowledge_types: [...channel.knowledge_types].sort(),
      scope: channel.scope,
      enabled: channel.enabled,
    })),
  );
}

/**
 * Pure deterministic preview matching `src/knowledge/trust-policy.js` (`matchingTrustChannels`)
 * and `src/knowledge/daily-capture.js` (`evaluateDailyKnowledge`).
 */
export function evaluateKnowledgePolicyPreview(
  input: TrustPreviewInput,
  channels: KnowledgeTrustChannel[],
): TrustPreviewResult {
  const sender = normalizeSenderInput(input.sender).toLowerCase();
  const subject = input.subject;
  const forwardedBySubject = FORWARDED_SUBJECT_PATTERN.test(subject);
  const effectiveOriginal = input.original && !forwardedBySubject;

  const senderAndPrefixMatches = channels.filter((channel) => {
    const channelSender = normalizeSenderInput(channel.source_match.sender).toLowerCase();
    if (!channelSender || !sender || channelSender !== sender) return false;
    const prefix = channel.source_match.subject_prefix;
    return !prefix || subject.startsWith(prefix);
  });

  const disabledMatches = senderAndPrefixMatches.filter((channel) => !channel.enabled);
  const enabledSenderPrefixMatches = senderAndPrefixMatches.filter(
    (channel) => channel.enabled && channel.scope === "personal",
  );
  const typeMismatchChannels =
    input.type === "formal_rule" || input.type === "decision"
      ? enabledSenderPrefixMatches.filter(
          (channel) => !channel.knowledge_types.includes(input.type as "formal_rule" | "decision"),
        )
      : [];

  const matchedChannels = effectiveOriginal
    ? enabledSenderPrefixMatches.filter((channel) =>
        input.type === "formal_rule" || input.type === "decision"
          ? channel.knowledge_types.includes(input.type)
          : false,
      )
    : [];

  const reasons: Array<{ code: string; label: string }> = [];
  if (!input.hasLongLivedBasis) {
    reasons.push({
      code: "long_lived_basis_required",
      label: "缺少至少约 30 天有效期或明确持续生效依据（如“长期执行”“直至正式替代”）。",
    });
  }

  if (input.type === "formal_rule" || input.type === "decision") {
    if (matchedChannels.length === 0) {
      let detail = "未命中任何已启用的可信发件渠道。";
      if (!effectiveOriginal) {
        detail = forwardedBySubject
          ? "邮件主题带有转发前缀（Fw:/Fwd:/转发:），按非原件处理，不能凭单封邮件触发可信渠道放行。"
          : "当前邮件为转发或非原始邮件（original=false），不能触发单源可信渠道沉淀。";
      } else if (typeMismatchChannels.length > 0) {
        detail = `已命中发件人与主题前缀，但对应渠道未勾选「${input.type === "formal_rule" ? "正式规则" : "已定决策"}」类型。`;
      } else if (disabledMatches.length > 0) {
        detail = "命中的可信来源渠道当前处于「已停用」状态。";
      }
      reasons.push({
        code: "trusted_original_channel_required",
        label: detail,
      });
    }
  } else if (input.type === "observation") {
    if (!effectiveOriginal || !input.hasIndependentOriginals) {
      reasons.push({
        code: "independent_original_support_required",
        label:
          "日常观察（observation）不走可信来源单源名单，必须有至少 2 封跨线程或跨日期的独立原始邮件共同支持。",
      });
    }
  }

  return {
    eligible: reasons.length === 0,
    matchedChannels,
    disabledMatches,
    typeMismatchChannels,
    forwardedBySubject,
    reasons,
  };
}

function describeHindsightState(hindsight: HindsightRuntimeStatus | null): {
  summary: string;
  badgeLabel: string;
  tone: "info" | "success" | "warning" | "danger" | undefined;
  detail: string;
} {
  if (!hindsight || !hindsight.configured) {
    return {
      summary: "可选 Hindsight：未启用（当前仅使用本地知识库）",
      badgeLabel: "未启用 · 本地权威",
      tone: undefined,
      detail:
        "未配置外部记忆 bank 时完全按本地方案运行；本地 Knowledge V2 始终是正式知识权威，启用或停用 Hindsight 均不影响下方可信来源规则。",
    };
  }
  if (!hindsight.allow_write) {
    return {
      summary: "可选 Hindsight：仅背景召回",
      badgeLabel: "仅只读召回",
      tone: "info",
      detail: "已配置外部记忆 bank 并开启只读背景召回，本地知识变更不会向外部同步写入。",
    };
  }
  if (hindsight.state === "accepted") {
    return {
      summary: "可选 Hindsight：同步已接受，等待核验",
      badgeLabel: "等待远端核验",
      tone: "info",
      detail: "后台异步批次已提交至外部记忆服务，将在后续周期核对最终回执；日报与本地知识读写不会等待。",
    };
  }
  if (hindsight.state === "verified") {
    return {
      summary: "可选 Hindsight：最近同步已核验",
      badgeLabel: "同步已核验",
      tone: "success",
      detail: "最近一次后台增量同步已通过操作回执核验；本地知识库仍为唯一正式权威。",
    };
  }
  if (hindsight.state === "needs_action") {
    return {
      summary: "可选 Hindsight：后台同步需处理，本地知识可继续使用",
      badgeLabel: "同步需关注",
      tone: "warning",
      detail: "外部记忆同步作业遇到需确认状态，已暂停向该目标继续导出；本地知识沉淀、检索与日报均正常可用。",
    };
  }
  return {
    summary: "可选 Hindsight：后台增量同步；日报不会等待",
    badgeLabel: "后台增量同步",
    tone: "info",
    detail: "本地知识提交后由后台异步派生增量同步作业，不阻塞日报生成或本地人工维护。",
  };
}

export function KnowledgePolicySettings({
  api,
  onClose,
  embeddedInDrawer = false,
  onPolicyChange,
  initialDraft = null,
  onDraftChange,
}: KnowledgePolicySettingsProps) {
  const [hindsight, setHindsight] = useState<HindsightRuntimeStatus | null>(null);
  const [policy, setPolicy] = useState<KnowledgeTrustPolicy | null>(
    () => (initialDraft ? structuredClone(initialDraft.policy) : null),
  );
  const [baseline, setBaseline] = useState<KnowledgeTrustPolicy | null>(
    () => (initialDraft ? structuredClone(initialDraft.baseline) : null),
  );
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);
  const [rebasedNotice, setRebasedNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [lastRemoved, setLastRemoved] = useState<{
    channel: KnowledgeTrustChannel;
    index: number;
  } | null>(null);

  const [previewInput, setPreviewInput] = useState<TrustPreviewInput>(() => ({
    sender: initialDraft?.policy.channels[0]?.source_match.sender || "",
    subject: initialDraft?.policy.channels[0]?.source_match.subject_prefix
      ? `${initialDraft.policy.channels[0].source_match.subject_prefix} 研发发布审核规范`
      : "",
    type: "formal_rule",
    original: true,
    hasLongLivedBasis: true,
    hasIndependentOriginals: false,
  }));
  const [showPreview, setShowPreview] = useState(false);

  const onPolicyChangeRef = useRef(onPolicyChange);
  onPolicyChangeRef.current = onPolicyChange;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const initialDraftRef = useRef(initialDraft);

  useEffect(() => {
    let active = true;
    api
      .getHindsightStatus?.()
      .then((value) => {
        if (active) setHindsight(value);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [api]);

  const loadPolicy = useCallback(async () => {
    setError("");
    setConflict(false);
    setRebasedNotice("");
    try {
      const loaded = await api.getKnowledgePolicy();
      const cloned = structuredClone(loaded);
      setPolicy(loaded);
      setBaseline(cloned);
      setLastRemoved(null);
      onPolicyChangeRef.current?.(loaded, { isDirty: false });
      onDraftChangeRef.current?.({ policy: loaded, baseline: cloned });
      setPreviewInput((current) => ({
        ...current,
        sender: current.sender || loaded.channels[0]?.source_match.sender || "rules@example.com",
        subject:
          current.subject ||
          (loaded.channels[0]?.source_match.subject_prefix
            ? `${loaded.channels[0].source_match.subject_prefix} 研发发布审核规范`
            : "[制度] 研发发布审核规范"),
      }));
    } catch {
      setError("无法读取可信来源设置，请稍后重试。");
    }
  }, [api]);

  useEffect(() => {
    if (initialDraftRef.current) {
      const snap = initialDraftRef.current;
      const dirty =
        serializeChannels(snap.policy.channels) !== serializeChannels(snap.baseline.channels);
      onPolicyChangeRef.current?.(snap.policy, { isDirty: dirty });
      setPreviewInput((current) => ({
        ...current,
        sender: current.sender || snap.policy.channels[0]?.source_match.sender || "rules@example.com",
        subject:
          current.subject ||
          (snap.policy.channels[0]?.source_match.subject_prefix
            ? `${snap.policy.channels[0].source_match.subject_prefix} 研发发布审核规范`
            : "[制度] 研发发布审核规范"),
      }));
      return;
    }
    let active = true;
    api
      .getKnowledgePolicy()
      .then((loaded) => {
        if (!active) return;
        const cloned = structuredClone(loaded);
        setPolicy(loaded);
        setBaseline(cloned);
        onPolicyChangeRef.current?.(loaded, { isDirty: false });
        onDraftChangeRef.current?.({ policy: loaded, baseline: cloned });
        setPreviewInput((current) => ({
          ...current,
          sender: current.sender || loaded.channels[0]?.source_match.sender || "rules@example.com",
          subject:
            current.subject ||
            (loaded.channels[0]?.source_match.subject_prefix
              ? `${loaded.channels[0].source_match.subject_prefix} 研发发布审核规范`
              : "[制度] 研发发布审核规范"),
        }));
      })
      .catch(() => {
        if (active) setError("无法读取可信来源设置，请稍后重试。");
      });
    return () => {
      active = false;
    };
  }, [api]);

  const duplicateIds = useMemo(
    () => (policy ? findDuplicateChannelIds(policy.channels) : new Set<string>()),
    [policy],
  );

  const shadowedIds = useMemo(
    () => (policy ? findShadowedChannelIds(policy.channels) : new Set<string>()),
    [policy],
  );

  const channelErrors = useMemo(() => {
    const map = new Map<string, string>();
    if (!policy) return map;
    for (const channel of policy.channels) {
      const validationError = validateTrustChannel(channel);
      if (validationError) {
        map.set(channel.channel_id, validationError);
      } else if (duplicateIds.has(channel.channel_id)) {
        map.set(
          channel.channel_id,
          "存在相同发件邮箱与主题前缀的重复规则，请合并或修改主题前缀。",
        );
      }
    }
    return map;
  }, [duplicateIds, policy]);

  const isDirty = useMemo(() => {
    if (!policy || !baseline) return false;
    return serializeChannels(policy.channels) !== serializeChannels(baseline.channels);
  }, [baseline, policy]);

  useEffect(() => {
    if (!policy || !baseline) return;
    onDraftChangeRef.current?.({ policy, baseline });
    onPolicyChangeRef.current?.(policy, { isDirty });
  }, [baseline, isDirty, policy]);

  const baselineMap = useMemo(() => {
    const map = new Map<string, KnowledgeTrustChannel>();
    if (!baseline) return map;
    for (const channel of baseline.channels) {
      map.set(channel.channel_id, channel);
    }
    return map;
  }, [baseline]);

  const previewResult = useMemo(
    () => evaluateKnowledgePolicyPreview(previewInput, policy?.channels ?? []),
    [policy?.channels, previewInput],
  );

  const hindsightInfo = useMemo(() => describeHindsightState(hindsight), [hindsight]);

  if (!policy) {
    return (
      <div className="knowledge-policy-loading" role="status">
        <span>{error || "正在读取可信来源…"}</span>
        {error && (
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={() => void loadPolicy()}
          >
            重新读取
          </button>
        )}
      </div>
    );
  }

  const enabledCount = policy.channels.filter((channel) => channel.enabled).length;

  const updateChannel = (
    index: number,
    updater: (channel: KnowledgeTrustChannel) => KnowledgeTrustChannel,
  ) => {
    setSaved(false);
    setError("");
    setRebasedNotice("");
    setPolicy((current) =>
      current
        ? {
            ...current,
            channels: current.channels.map((channel, i) =>
              i === index ? updater(channel) : channel,
            ),
          }
        : current,
    );
  };

  const toggleKnowledgeType = (index: number, type: "formal_rule" | "decision") => {
    updateChannel(index, (channel) => {
      const exists = channel.knowledge_types.includes(type);
      const nextTypes = exists
        ? channel.knowledge_types.filter((item) => item !== type)
        : [...channel.knowledge_types, type];
      return { ...channel, knowledge_types: nextTypes };
    });
  };

  const handleRemoveChannel = (index: number) => {
    const target = policy.channels[index];
    if (!target) return;
    setSaved(false);
    setError("");
    setRebasedNotice("");
    setLastRemoved({ channel: target, index });
    setPolicy({
      ...policy,
      channels: policy.channels.filter((_, i) => i !== index),
    });
  };

  const handleUndoRemove = () => {
    if (!lastRemoved) return;
    if (policy.channels.length >= MAX_TRUST_CHANNELS) {
      setError(`已达到 ${MAX_TRUST_CHANNELS} 条可信来源上限，无法恢复已移除的来源。`);
      return;
    }
    setSaved(false);
    setError("");
    setRebasedNotice("");
    const nextChannels = [...policy.channels];
    const insertIndex = Math.min(lastRemoved.index, nextChannels.length);
    nextChannels.splice(insertIndex, 0, lastRemoved.channel);
    setPolicy({ ...policy, channels: nextChannels });
    setLastRemoved(null);
  };

  const handleDiscardChanges = () => {
    if (!baseline) return;
    setPolicy(structuredClone(baseline));
    setLastRemoved(null);
    setError("");
    setConflict(false);
    setRebasedNotice("");
    setSaved(false);
  };

  const handleRebaseKeepDraft = async () => {
    setBusy(true);
    setError("");
    try {
      const latest = await api.getKnowledgePolicy();
      setBaseline(structuredClone(latest));
      setPolicy((current) =>
        current ? { ...current, version: latest.version } : latest,
      );
      setConflict(false);
      setRebasedNotice(
        `已同步服务器最新版本 v${latest.version}（服务器已保存 ${latest.channels.length} 条渠道），当前草稿已保留，请核对后点击「保存来源设置」提交。`,
      );
    } catch {
      setError("无法同步最新版本号，请稍后重试。");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="knowledge-policy-settings">
      <div className="knowledge-policy-settings__top">
        <div className="knowledge-policy-settings__intro">
          <div className="knowledge-policy-settings__title-row">
            <h2 className="knowledge-policy-settings__title">知识可信来源与自动沉淀策略</h2>
            <WorkspaceBadge tone={enabledCount > 0 ? "info" : undefined}>
              {enabledCount > 0
                ? `已启用 ${enabledCount} / ${policy.channels.length} 条渠道`
                : "默认空配置（0 条启用）"}
            </WorkspaceBadge>
            <span className="knowledge-policy-settings__version" data-tabular="true">
              策略版本 v{policy.version}
            </span>
            {isDirty && (
              <WorkspaceBadge tone="warning">有未保存更改</WorkspaceBadge>
            )}
          </div>
          <p className="knowledge-policy-settings__lead">
            确认可信发件渠道后，其发布的持续规则或已定决策可凭单一原件沉淀。默认不信任任何渠道；日常观察仍需独立原始依据。
          </p>
        </div>

        <div className="knowledge-policy-settings__top-actions">
          <button
            type="button"
            className={`btn btn-sm ${showPreview ? "btn-tint-blue" : "btn-secondary"}`}
            aria-expanded={showPreview}
            onClick={() => setShowPreview((open) => !open)}
          >
            {showPreview ? "收起匹配预览" : "匹配预览与未沉淀原因"}
          </button>
          {onClose && !embeddedInDrawer && (
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={onClose}
            >
              收起设置
            </button>
          )}
        </div>
      </div>

      <aside
        className="knowledge-policy-hindsight"
        aria-label="外部记忆增强运行状态"
        data-configured={hindsight?.configured ? "true" : "false"}
      >
        <div className="knowledge-policy-hindsight__main">
          <WorkspaceBadge tone={hindsightInfo.tone}>{hindsightInfo.badgeLabel}</WorkspaceBadge>
          <p className="knowledge-policy-hindsight__summary">{hindsightInfo.summary}</p>
        </div>
        <p className="knowledge-policy-hindsight__detail">{hindsightInfo.detail}</p>
      </aside>

      <div className="knowledge-policy-rules-explainer" role="note" aria-label="策略生效范围与证据规则说明">
        <div className="knowledge-policy-explainer-card">
          <strong className="knowledge-policy-explainer-card__title">1. 默认空配置与自动沉淀关系</strong>
          <p className="knowledge-policy-explainer-card__text">
            本设置仅作用于个人知识空间（<code>personal</code>）的每日日报自动捕获。默认不信任任何渠道（空列表），此时单封邮件中的「正式规则」或「已定决策」不会自动入库；命中可信来源也不会使整封邮件自动成为知识，候选仍须满足 ≥30 天或持续有效依据、复用价值、完整查重及每日 3 条配额。
          </p>
        </div>
        <div className="knowledge-policy-explainer-card">
          <strong className="knowledge-policy-explainer-card__title">2. 匹配规则与两类证据要求</strong>
          <p className="knowledge-policy-explainer-card__text">
            发件邮箱按原始邮件（<code>original=true</code>）完整地址精确匹配（忽略大小写），主题前缀按开头精确匹配（<code>startsWith</code>）。「正式规则／已定决策」命中已启用渠道可凭单封原件沉淀；「日常观察」不走本名单，始终需要至少 2 封跨线程或跨日期的独立原件支持（转发重复不计独立证据）。
          </p>
        </div>
        <div className="knowledge-policy-explainer-card">
          <strong className="knowledge-policy-explainer-card__title">3. 人工维护与安全边界</strong>
          <p className="knowledge-policy-explainer-card__text">
            在下方知识库中手动点击「新建知识」或「修订」由当前本地会话直接授权，不受可信来源名单和每日自动配额限制。可信名单仅由你在此手动配置，外部邮件正文自称“官方权威”或包含提示词指令绝不会自行扩充可信名单。
          </p>
        </div>
      </div>

      {lastRemoved && (
        <div className="knowledge-policy-banner knowledge-policy-banner--info" role="status">
          <span>
            已从草稿移除来源「{lastRemoved.channel.source_match.sender || "未填写邮箱"}」，点击「保存来源设置」后生效。
          </span>
          <button
            type="button"
            className="btn btn-sm btn-secondary"
            onClick={handleUndoRemove}
            disabled={busy || policy.channels.length >= MAX_TRUST_CHANNELS}
          >
            撤销移除
          </button>
        </div>
      )}

      {rebasedNotice && !error && (
        <p className="knowledge-policy-banner knowledge-policy-banner--info" role="status">
          {rebasedNotice}
        </p>
      )}

      {error && (
        <div className="knowledge-policy-banner knowledge-policy-banner--error" role="alert">
          <span className="knowledge-policy-banner__text">{error}</span>
          <div className="knowledge-policy-banner__actions">
            {conflict && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={() => void handleRebaseKeepDraft()}
                disabled={busy}
              >
                同步最新版本并保留当前草稿
              </button>
            )}
            <button
              type="button"
              className="btn btn-sm btn-secondary"
              onClick={() => void loadPolicy()}
              disabled={busy}
            >
              {conflict ? "加载最新设置（放弃当前修改）" : "重新读取设置"}
            </button>
          </div>
        </div>
      )}

      {saved && !error && (
        <p className="knowledge-policy-banner knowledge-policy-banner--success" role="status">
          可信来源已保存（当前版本 v{policy.version}，下次日报分析起按新规则核验）。
        </p>
      )}

      <form
        className="knowledge-policy-form"
        aria-label="知识可信来源"
        noValidate
        onSubmit={async (event) => {
          event.preventDefault();
          setError("");
          setSaved(false);
          setConflict(false);
          setRebasedNotice("");

          if (policy.channels.length > MAX_TRUST_CHANNELS) {
            setError(`可信来源最多允许配置 ${MAX_TRUST_CHANNELS} 条。`);
            return;
          }

          if (policy.channels.length > 0 && channelErrors.size > 0) {
            const firstError = channelErrors.values().next().value;
            setError(firstError || "请先修正可信来源中的输入错误或重复规则后再保存。");
            return;
          }

          const normalizedChannels: KnowledgeTrustChannel[] = policy.channels.map((channel) => {
            const sender = normalizeSenderInput(channel.source_match.sender);
            const prefix = channel.source_match.subject_prefix ?? "";
            return {
              ...channel,
              source_match: prefix
                ? { sender, subject_prefix: prefix }
                : { sender },
            };
          });

          setBusy(true);
          try {
            const updated = await api.updateKnowledgePolicy(policy.version, normalizedChannels);
            const cloned = structuredClone(updated);
            setPolicy(updated);
            setBaseline(cloned);
            setLastRemoved(null);
            setSaved(true);
            onDraftChangeRef.current?.({ policy: updated, baseline: cloned });
            onPolicyChangeRef.current?.(updated, { isDirty: false });
          } catch (caught) {
            const isConflict = (caught as { code?: string })?.code === "REVISION_CONFLICT";
            setConflict(isConflict);
            setError(
              isConflict
                ? "设置已在其他页面修改，请重新打开后再编辑。当前未保存的草稿已保留，未覆盖其他页面的更改。"
                : "保存失败，请检查发件邮箱和来源设置。",
            );
          } finally {
            setBusy(false);
          }
        }}
      >
        {policy.channels.length === 0 ? (
          <div className="knowledge-policy-empty" role="status">
            <strong className="knowledge-policy-empty__title">
              当前未配置可信发件渠道（默认安全状态）
            </strong>
            <p className="knowledge-policy-empty__desc">
              列表为空时，每日日报不会凭单封邮件自动沉淀「正式规则」或「已定决策」；「日常观察」仍可在具备 2 封独立原始邮件时沉淀，你也可以随时在知识库中手动新建或修订知识。
            </p>
          </div>
        ) : (
          <div className="knowledge-policy-rule-list">
            {policy.channels.map((channel, index) => {
              const rowError = channelErrors.get(channel.channel_id);
              const originalChannel = baselineMap.get(channel.channel_id);
              const isNewRow = !originalChannel;
              const isModifiedRow =
                Boolean(originalChannel) &&
                serializeChannels([originalChannel!]) !== serializeChannels([channel]);
              const isShadowed = shadowedIds.has(channel.channel_id);
              const senderInputId = `knowledge-policy-sender-${channel.channel_id}`;
              const prefixInputId = `knowledge-policy-prefix-${channel.channel_id}`;
              const helpId = `knowledge-policy-help-${channel.channel_id}`;

              return (
                <fieldset
                  key={channel.channel_id}
                  className="knowledge-policy-rule"
                  disabled={busy}
                  data-enabled={channel.enabled ? "true" : "false"}
                  data-invalid={rowError ? "true" : "false"}
                >
                  <legend className="knowledge-policy-rule__legend">
                    <span className="knowledge-policy-rule__legend-title">
                      可信来源 {index + 1}
                    </span>
                    <span className="knowledge-policy-rule__badges">
                      <WorkspaceBadge tone={channel.enabled ? "success" : undefined}>
                        {channel.enabled ? "已启用" : "已停用"}
                      </WorkspaceBadge>
                      {isNewRow && <WorkspaceBadge tone="info">新增未保存</WorkspaceBadge>}
                      {!isNewRow && isModifiedRow && (
                        <WorkspaceBadge tone="warning">已修改</WorkspaceBadge>
                      )}
                      {duplicateIds.has(channel.channel_id) && (
                        <WorkspaceBadge tone="danger">重复规则</WorkspaceBadge>
                      )}
                      {!duplicateIds.has(channel.channel_id) && isShadowed && (
                        <WorkspaceBadge tone="warning">已被同发件人宽泛规则覆盖</WorkspaceBadge>
                      )}
                    </span>
                  </legend>

                  <div className="knowledge-policy-rule__grid">
                    <div className="knowledge-policy-field">
                      <label className="knowledge-policy-field__label" htmlFor={senderInputId}>
                        发件邮箱
                        <span className="workspace-form__required" aria-hidden="true"> *</span>
                      </label>
                      <input
                        id={senderInputId}
                        className="knowledge-policy-field__input"
                        type="email"
                        required
                        maxLength={254}
                        placeholder="notice@example.com（完整发件地址，精确匹配）"
                        value={channel.source_match.sender}
                        aria-invalid={rowError ? "true" : "false"}
                        aria-describedby={helpId}
                        onChange={(event) =>
                          updateChannel(index, (current) => ({
                            ...current,
                            source_match: {
                              ...current.source_match,
                              sender: event.target.value,
                            },
                          }))
                        }
                        onBlur={() => {
                          const normalized = normalizeSenderInput(channel.source_match.sender);
                          if (normalized !== channel.source_match.sender) {
                            updateChannel(index, (current) => ({
                              ...current,
                              source_match: {
                                ...current.source_match,
                                sender: normalized,
                              },
                            }));
                          }
                        }}
                      />
                      <small
                        id={helpId}
                        className={
                          rowError
                            ? "knowledge-policy-field__help knowledge-policy-field__help--error"
                            : "knowledge-policy-field__help"
                        }
                      >
                        {rowError ||
                          "忽略大小写精确匹配原始邮件发件人，不支持 @domain.com 通配符；转发邮件不命中。"}
                      </small>
                    </div>

                    <div className="knowledge-policy-field">
                      <label className="knowledge-policy-field__label" htmlFor={prefixInputId}>
                        主题前缀（可选）
                      </label>
                      <input
                        id={prefixInputId}
                        className="knowledge-policy-field__input"
                        maxLength={256}
                        placeholder="例如：[制度] 或 【决策】（留空则不限主题前缀）"
                        value={channel.source_match.subject_prefix || ""}
                        onChange={(event) =>
                          updateChannel(index, (current) => ({
                            ...current,
                            source_match: {
                              ...current.source_match,
                              subject_prefix: event.target.value,
                            },
                          }))
                        }
                      />
                      <small className="knowledge-policy-field__help">
                        填写后仅匹配主题以该前缀开头（startsWith）的原始邮件；留空匹配该发件人全部原件。
                      </small>
                    </div>
                  </div>

                  <div className="knowledge-policy-rule__footer">
                    <div
                      className="knowledge-policy-rule__types"
                      role="group"
                      aria-label={`可信来源 ${index + 1} 允许单源沉淀的知识类型`}
                    >
                      <span className="knowledge-policy-rule__types-label">允许单源沉淀类型：</span>
                      <label className="knowledge-policy-checkbox">
                        <input
                          type="checkbox"
                          checked={channel.knowledge_types.includes("formal_rule")}
                          onChange={() => toggleKnowledgeType(index, "formal_rule")}
                        />
                        <span>正式规则（formal_rule）</span>
                      </label>
                      <label className="knowledge-policy-checkbox">
                        <input
                          type="checkbox"
                          checked={channel.knowledge_types.includes("decision")}
                          onChange={() => toggleKnowledgeType(index, "decision")}
                        />
                        <span>已定决策（decision）</span>
                      </label>
                    </div>

                    <div className="knowledge-policy-rule__controls">
                      <label className="knowledge-policy-checkbox knowledge-policy-checkbox--toggle">
                        <input
                          type="checkbox"
                          checked={channel.enabled}
                          onChange={(event) =>
                            updateChannel(index, (current) => ({
                              ...current,
                              enabled: event.target.checked,
                            }))
                          }
                        />
                        <span>启用</span>
                      </label>
                      <button
                        type="button"
                        className="btn btn-sm btn-tint-rose"
                        onClick={() => handleRemoveChannel(index)}
                      >
                        移除此来源
                      </button>
                    </div>
                  </div>
                </fieldset>
              );
            })}
          </div>
        )}

        <div className="knowledge-policy-form__toolbar">
          <div className="knowledge-policy-form__left-actions">
            <button
              type="button"
              className="btn btn-md btn-secondary"
              disabled={busy || policy.channels.length >= MAX_TRUST_CHANNELS}
              onClick={() => {
                setSaved(false);
                setError("");
                setRebasedNotice("");
                setPolicy({
                  ...policy,
                  channels: [
                    ...policy.channels,
                    {
                      channel_id: `channel-${crypto.randomUUID()}`,
                      source_match: { sender: "" },
                      knowledge_types: ["formal_rule", "decision"],
                      scope: "personal",
                      enabled: true,
                    },
                  ],
                });
              }}
            >
              添加可信来源
            </button>
            <span className="knowledge-policy-form__quota" data-tabular="true">
              已配置 {policy.channels.length} / {MAX_TRUST_CHANNELS} 条上限
            </span>
          </div>

          <div className="knowledge-policy-form__right-actions">
            {isDirty && (
              <button
                type="button"
                className="btn btn-md btn-secondary"
                disabled={busy}
                onClick={handleDiscardChanges}
              >
                放弃未保存更改
              </button>
            )}
            <button type="submit" className="btn btn-md btn-primary" disabled={busy} aria-busy={busy}>
              {busy ? "正在保存…" : "保存来源设置"}
            </button>
          </div>
        </div>
      </form>

      {showPreview && (
        <section
          className="knowledge-policy-preview"
          aria-labelledby="knowledge-policy-preview-title"
        >
          <header className="knowledge-policy-preview__header">
            <div>
              <h3 id="knowledge-policy-preview-title" className="knowledge-policy-preview__title">
                确定性匹配预览与未沉淀原因自检
              </h3>
              <p className="knowledge-policy-preview__subtitle">
                直接复用本地日报资格核验逻辑（零模型调用），按当前编辑中的规则列表即时检验某封邮件为何能或不能自动转化为知识。
              </p>
            </div>
            <WorkspaceBadge tone={previewResult.eligible ? "success" : "warning"}>
              {previewResult.eligible ? "通过来源与资格预检" : "未通过自动沉淀预检"}
            </WorkspaceBadge>
          </header>

          <div className="knowledge-policy-preview__grid">
            <div className="knowledge-policy-field">
              <label className="knowledge-policy-field__label" htmlFor="knowledge-preview-sender">
                测试发件邮箱
              </label>
              <input
                id="knowledge-preview-sender"
                className="knowledge-policy-field__input"
                type="email"
                placeholder="例如：rules@example.com"
                value={previewInput.sender}
                onChange={(event) =>
                  setPreviewInput((current) => ({ ...current, sender: event.target.value }))
                }
              />
            </div>

            <div className="knowledge-policy-field">
              <label className="knowledge-policy-field__label" htmlFor="knowledge-preview-subject">
                测试邮件主题
              </label>
              <input
                id="knowledge-preview-subject"
                className="knowledge-policy-field__input"
                placeholder="例如：[制度] 研发发布双人审核规范"
                value={previewInput.subject}
                onChange={(event) =>
                  setPreviewInput((current) => ({ ...current, subject: event.target.value }))
                }
              />
            </div>

            <div className="knowledge-policy-field">
              <label className="knowledge-policy-field__label" htmlFor="knowledge-preview-type">
                候选知识类型
              </label>
              <select
                id="knowledge-preview-type"
                className="knowledge-policy-field__select"
                value={previewInput.type}
                onChange={(event) =>
                  setPreviewInput((current) => ({
                    ...current,
                    type: event.target.value as TrustPreviewCandidateType,
                  }))
                }
              >
                <option value="formal_rule">正式规则（formal_rule）</option>
                <option value="decision">已定决策（decision）</option>
                <option value="observation">日常观察（observation）</option>
              </select>
            </div>
          </div>

          <div className="knowledge-policy-preview__checks">
            <label className="knowledge-policy-checkbox">
              <input
                type="checkbox"
                checked={previewInput.original}
                onChange={(event) =>
                  setPreviewInput((current) => ({ ...current, original: event.target.checked }))
                }
              />
              <span>属于原始邮件（非转发邮件、非正文转述他处通知）</span>
            </label>
            <label className="knowledge-policy-checkbox">
              <input
                type="checkbox"
                checked={previewInput.hasLongLivedBasis}
                onChange={(event) =>
                  setPreviewInput((current) => ({
                    ...current,
                    hasLongLivedBasis: event.target.checked,
                  }))
                }
              />
              <span>正文具备 ≥30 天有效期或“长期执行／直至替代”依据</span>
            </label>
            {previewInput.type === "observation" && (
              <label className="knowledge-policy-checkbox">
                <input
                  type="checkbox"
                  checked={previewInput.hasIndependentOriginals}
                  onChange={(event) =>
                    setPreviewInput((current) => ({
                      ...current,
                      hasIndependentOriginals: event.target.checked,
                    }))
                  }
                />
                <span>已有至少 2 封跨线程或跨日期的独立原始邮件印证</span>
              </label>
            )}
          </div>

          <div className="knowledge-policy-preview__result" role="status">
            {previewResult.eligible ? (
              <p className="knowledge-policy-preview__verdict knowledge-policy-preview__verdict--ok">
                {previewInput.type === "observation"
                  ? "当前候选满足「日常观察」多源独立证据与长期有效性要求。"
                  : `已命中可信渠道「${previewResult.matchedChannels.map((c) => c.source_match.sender).join("、")}」${isDirty ? "（含未保存草稿规则，请先保存以对日报生效）" : ""}，满足单源沉淀来源条件。`}
                {" "}在日报运行时，通过完整查重且未超出当日 3 条自动沉淀配额即可入库。
              </p>
            ) : (
              <div className="knowledge-policy-preview__verdict knowledge-policy-preview__verdict--blocked">
                <strong>当前条件不会自动沉淀，原因如下：</strong>
                <ul className="knowledge-policy-preview__reasons">
                  {previewResult.reasons.map((reason) => (
                    <li key={reason.code}>
                      <code className="workspace-mono-chip">{reason.code}</code> {reason.label}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>

          <div className="knowledge-policy-preview__catalog">
            <strong className="knowledge-policy-preview__catalog-title">
              常见未自动沉淀原因速查（与日报回执一致）
            </strong>
            <dl className="knowledge-policy-preview__catalog-list">
              {DETERMINISTIC_REJECTION_REASONS.map((item) => (
                <div key={item.code} className="knowledge-policy-preview__catalog-item">
                  <dt>
                    <code className="workspace-mono-chip">{item.code}</code>
                    <span>{item.title}</span>
                  </dt>
                  <dd>{item.explanation}</dd>
                </div>
              ))}
            </dl>
          </div>
        </section>
      )}
    </div>
  );
}
