import { htmlToText } from "../../domain/text.js";
import { hashCanonical } from "../../domain/canonical.js";
import { WorkspaceError } from "../../domain/errors.js";
import { assertIdempotencyKey, IDEMPOTENCY_KEY_PATTERN_SOURCE } from "../../domain/ids.js";

/**
 * Human compose send use case (application layer).
 *
 * Claims one send attempt for a compose session, applies the recipient policy,
 * sends once through the injected transport and settles verified/unverified
 * outcomes. All collaborators are injected by the legacy facade
 * `src/services/human-compose-send-service.js`.
 */

const SAFE_FAILURE = /^[A-Za-z][A-Za-z0-9_.:-]{0,120}$/u;
const SENDABLE_STATUSES = new Set(["editing", "failed"]);
const SEND_READBACK_TIMEOUT_MS = 15_000;
const SEND_THREAD_LOOKUP_TIMEOUT_MS = 2_000;

function sendError(code, message, status = 400, details, retryable = false) {
  return new WorkspaceError(code, message, { status, details, retryable });
}

function normalizeRequestId(value) {
  try {
    return assertIdempotencyKey(value, "req");
  } catch {
    throw sendError(
      "COMPOSE_REQUEST_ID_INVALID",
      `Compose request_id must match ${IDEMPOTENCY_KEY_PATTERN_SOURCE} — "req_" followed by 8 to 128 letters, digits, hyphens or underscores.`,
    );
  }
}

function normalizeVersion(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw sendError("COMPOSE_VERSION_INVALID", "Compose expected_version is invalid");
  return value;
}

function errorCode(error, fallback) {
  const code = String(error?.code || "");
  return SAFE_FAILURE.test(code) ? code : fallback;
}

function errorMessage(error) {
  return String(error?.message || error || "操作失败").replace(/\s+/gu, " ").slice(0, 300);
}

function sendInProgress(session) {
  return {
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: session.active_send_id,
    status: "send_in_progress",
    server_accepted: false,
    sent_api_mid: session.sent_api_mid || null,
    sent_rfc_message_id: session.sent_rfc_message_id || null,
    session,
    attempt: null,
  };
}

function publicVerification(verification) {
  return {
    ok: Boolean(verification?.ok),
    attempts: Number.isSafeInteger(verification?.attempts) && verification.attempts >= 0 ? verification.attempts : 0,
    sent_mid: verification?.sentMid || null,
    sent_server_mid: verification?.sentServerMid || null,
    failures: Array.isArray(verification?.failures)
      ? verification.failures.filter((item) => typeof item === "string" && SAFE_FAILURE.test(item)).slice(0, 12)
      : [],
  };
}

function publicTransportResult(result) {
  if (!result || typeof result !== "object") return {};
  return {
    ...(typeof result.mid === "string" ? { mid: result.mid } : {}),
    ...(typeof result.msid === "string" || typeof result.msid === "number" ? { msid: String(result.msid) } : {}),
    ...(Number.isSafeInteger(result.mailSize) ? { mailSize: result.mailSize } : {}),
    ...(Array.isArray(result.uploadedAttachments)
      ? {
        uploadedAttachments: result.uploadedAttachments.map((item) => ({
          ...(typeof item?.id === "string" ? { id: item.id } : {}),
          ...(typeof item?.name === "string" ? { name: item.name } : {}),
          ...(typeof item?.filename === "string" ? { filename: item.filename } : {}),
          ...(Number.isSafeInteger(item?.sourceIndex) && item.sourceIndex >= 0 ? { sourceIndex: item.sourceIndex } : {}),
        })),
      }
      : {}),
  };
}

/**
 * The answered inbound row and its still-open work, if any.
 *
 * Human compose shares the draft delivery contract: a settled reply target
 * keeps its actions untouched, and the send receipt names the leftover
 * pending count so an explicit done/skip decision can follow.
 */
function publicReplyTarget(replyTarget) {
  if (!replyTarget || typeof replyTarget !== "object") return null;
  // `finishSend` persists the public snake_case shape, while `verify` merges
  // both the fresh camelCase settle result and the stored public shape. Both
  // must project to the same receipt.
  const rawEmailId = replyTarget.emailId ?? replyTarget.email_id;
  if (rawEmailId === null || rawEmailId === undefined) return null;
  const emailId = Number(rawEmailId);
  if (!Number.isSafeInteger(emailId) || emailId < 1) return null;
  const relatedPendingCount = Number(replyTarget.relatedPendingCount ?? replyTarget.related_pending_count ?? 0);
  return {
    email_id: emailId,
    related_pending_count: Number.isSafeInteger(relatedPendingCount) && relatedPendingCount >= 0 ? relatedPendingCount : 0,
    ambiguous: replyTarget.ambiguous === true,
  };
}

function completeResult({ session, attempt }) {
  return {
    schema_version: 1,
    compose_id: session.compose_id,
    send_id: attempt.send_id,
    request_id: attempt.request_id,
    status: attempt.status,
    server_accepted: attempt.server_accepted,
    sent_api_mid: attempt.sent_api_mid,
    sent_rfc_message_id: attempt.sent_rfc_message_id,
    verification: publicVerification(attempt.verification),
    attachment_materialization: attempt.result?.attachment_materialization || null,
    reply_target: publicReplyTarget(attempt.result?.reply_target),
    session,
    attempt,
  };
}

function validateSendableSession(session, { authoredSignatureBlocks, authoredMailHtml }) {
  if (!session || !SENDABLE_STATUSES.has(session.status)) {
    if (session?.status === "sent_verified" || session?.status === "sent_unverified") {
      throw sendError("COMPOSE_ALREADY_SENT", "邮件已经提交过，请勿重复发送", 409, { status: session.status });
    }
    throw sendError("COMPOSE_NOT_SENDABLE", "Compose session cannot be sent in its current state", 409, { status: session?.status || null });
  }
  if (!Array.isArray(session.to) || session.to.length === 0) throw sendError("COMPOSE_RECIPIENTS_REQUIRED", "发送前至少需要一个收件人");
  if (typeof session.subject !== "string" || !session.subject.trim()) throw sendError("COMPOSE_SUBJECT_REQUIRED", "发送前必须填写主题");
  if (typeof session.text_body !== "string" || !session.text_body.trim()) throw sendError("COMPOSE_BODY_REQUIRED", "发送前正文不能为空");
  const blocks = authoredSignatureBlocks(session.html_body);
  if (blocks.length === 1) {
    const { start, end } = blocks[0];
    const body = session.html_body.slice(0, start) + authoredMailHtml(session.html_body).slice(end);
    if (!htmlToText(body).trim()) throw sendError("COMPOSE_BODY_REQUIRED", "发送前正文不能为空");
  }
}

function completeAttachmentMaterialization() {
  return { status: "ready", total: 0, materialized: 0, pending: [], errors: [] };
}

function pendingAttachmentMaterialization(sources, reason) {
  return {
    status: "pending",
    total: sources.length,
    materialized: 0,
    pending: sources.map(({ filename }) => ({ filename })),
    errors: [{ reason }],
  };
}

function composeSendContext(composeService, composeId) {
  if (typeof composeService.getSendContext === "function") return composeService.getSendContext(composeId);
  return {
    session: composeService.getSession(composeId),
    intent: { mode: "new", replyScope: "sender", sourceEmailId: null, replyToApiMid: null, replyTargetRfcMessageId: null },
  };
}

function isTargetedIntent(intent) {
  return intent?.mode === "reply" || intent?.mode === "forward";
}

async function readBoundReplyTarget(transport, intent) {
  const replyTo = typeof intent?.replyToApiMid === "string" ? intent.replyToApiMid.trim() : "";
  const details = intent?.sourceEmailId ? { source_email_id: intent.sourceEmailId } : undefined;
  if (!replyTo) {
    throw sendError("COMPOSE_REPLY_TARGET_UNAVAILABLE", "原邮件已无法定位，未发送本次操作", 409, details);
  }

  let targetMessage;
  try {
    targetMessage = await transport.readMessage(replyTo, { includeEmlFallback: false });
  } catch {
    throw sendError("COMPOSE_REPLY_TARGET_UNAVAILABLE", "原邮件暂时无法读取，未发送本次操作", 503, details, true);
  }
  const actualMessageId = typeof targetMessage?.messageId === "string" ? targetMessage.messageId.trim() : "";
  if (!actualMessageId) {
    throw sendError("COMPOSE_REPLY_TARGET_UNAVAILABLE", "原邮件身份无法确认，未发送本次操作", 409, details);
  }
  const expectedMessageId = typeof intent?.replyTargetRfcMessageId === "string"
    ? intent.replyTargetRfcMessageId.trim()
    : "";
  if (expectedMessageId && actualMessageId !== expectedMessageId) {
    throw sendError("COMPOSE_REPLY_TARGET_CHANGED", "原邮件身份已变化，请重新打开邮件后再操作", 409, details);
  }
  return targetMessage;
}

export function createHumanComposeSendUseCase({
  db,
  composeService,
  recipientPolicy = null,
  idempotencyStore = null,
  // Injected collaborators (adapters). The legacy facade wires them.
  sessionFactory,
  policyLoader,
  verifySentDelivery: verifyDelivery,
  persistObservedSentMessage: persistObserved,
  stageAttachments,
  cleanupStage,
  finalizeAttachments,
  isProtectedRecipient,
  createOperationIdempotencyAdapter,
  authoredMailHtml,
  authoredSignatureBlocks,
  composeVerifiedStatus,
  settleReplyTargetAfterSend,
} = {}) {
  if (!db) throw new TypeError("Human compose send service requires db");
  if (!composeService || typeof composeService.getSession !== "function" || typeof composeService.claimSend !== "function") {
    throw new TypeError("Human compose send service requires composeService");
  }
  for (const [name, value] of Object.entries({
    sessionFactory,
    policyLoader,
    verifyDelivery,
    persistObserved,
    stageAttachments,
    cleanupStage,
    finalizeAttachments,
    isProtectedRecipient,
    createOperationIdempotencyAdapter,
    authoredMailHtml,
    authoredSignatureBlocks,
    composeVerifiedStatus,
    settleReplyTargetAfterSend,
  })) {
    if (typeof value !== "function") {
      throw new TypeError(`HumanComposeSendUseCase requires the ${name} collaborator`);
    }
  }
  const idempotency = idempotencyStore || createOperationIdempotencyAdapter({ db });

  function operationId(composeId, requestId) {
    return `hcs-send:${composeId}:${requestId}`;
  }

  function sendPolicy(session) {
    let snapshot;
    try {
      snapshot = recipientPolicy || policyLoader();
    } catch (error) {
      throw sendError("COMPOSE_RECIPIENT_POLICY_UNAVAILABLE", "收件人保护策略当前不可用，发送已阻断", 503, undefined, false);
    }
    const recipients = [...new Set([...(session.to || []), ...(session.cc || []), ...(session.bcc || [])])];
    const blocked = recipients.filter((address) => isProtectedRecipient(address, snapshot));
    return { snapshot, blocked };
  }

  function finishFailure(composeId, sendId, error) {
    const finished = composeService.finishSend(composeId, sendId, {
      status: "failed_before_accept",
      serverAccepted: false,
      verification: { ok: false, attempts: 0, failures: [errorCode(error, "send_failed")] },
      result: { attachment_materialization: null },
      errorCode: errorCode(error, "COMPOSE_SEND_FAILED"),
      errorMessage: errorMessage(error),
    });
    return completeResult(finished);
  }

  async function materializeAttachments({ transport, verification, sentMid, sources, uploadedAttachments, persisted }) {
    if (!sources.length) return completeAttachmentMaterialization();
    if (!verification.message) return pendingAttachmentMaterialization(sources, "readback_unavailable");
    const uploaded = Array.isArray(uploadedAttachments) ? uploadedAttachments : [];
    if (uploaded.length < sources.length) return pendingAttachmentMaterialization(sources, "upload_manifest_incomplete");
    return finalizeAttachments({
      db,
      session: transport,
      emailId: persisted?.emailId,
      apiMid: verification.message.mid || sentMid,
      messageId: verification.message.messageId,
      attachments: verification.message.attachments || [],
      sources,
      uploadedAttachments: uploaded,
    });
  }

  async function send({ composeId, expectedVersion, requestId, force = false } = {}) {
    const startedAt = performance.now();
    const context = composeSendContext(composeService, composeId);
    const session = context.session;
    const intent = context.intent || { mode: "new", replyToApiMid: null, replyTargetRfcMessageId: null };
    const version = normalizeVersion(expectedVersion);
    const normalizedRequestId = normalizeRequestId(requestId);
    if (session.status === "sending") return sendInProgress(session);

    const requestHash = hashCanonical("human-compose-send-request", 1, {
      schema_version: 1,
      compose_id: session.compose_id,
      expected_version: version,
      content_hash: session.content_hash,
      force: Boolean(force),
    });
    const id = operationId(session.compose_id, normalizedRequestId);
    const state = idempotency.begin({
      operationId: id,
      operation: "human-compose.send",
      requestHash,
      request: { compose_id: session.compose_id, expected_version: version, content_hash: session.content_hash, force: Boolean(force) },
    });
    if (state.status === "replay") return state.response;
    if (state.status === "in_progress") return sendInProgress(session);

    let claim;
    let stage = null;
    let serverAccepted = false;
    let sendResult = null;
    let verification = null;
    let targetMessage = null;
    const targeted = isTargetedIntent(intent);
    const replyTo = targeted ? intent.replyToApiMid : null;
    try {
      validateSendableSession(session, { authoredSignatureBlocks, authoredMailHtml });
      if (session.version !== version) throw sendError("COMPOSE_VERSION_CONFLICT", "Compose session was updated elsewhere", 409, { current_version: session.version });
      const protection = sendPolicy(session);
      if (protection.blocked.length > 0 && !force) {
        throw sendError("COMPOSE_PROTECTED_RECIPIENTS", "收件人命中保护策略，需要二次确认后才能发送", 409, {
          blocked_count: protection.blocked.length,
          policy_version: protection.snapshot?.policy_version || null,
        });
      }

      // Validate the immutable source before claiming a send attempt. A
      // changed or unreadable source must never be turned into a new thread.
      const transport = sessionFactory();
      if (targeted) {
        await transport.init();
        targetMessage = await readBoundReplyTarget(transport, intent);
      }

      claim = composeService.claimSend(session.compose_id, {
        expected_version: version,
        request_id: normalizedRequestId,
        payload_hash: session.content_hash,
      });
      if (claim.kind === "in_progress") {
        const result = sendInProgress(claim.session);
        idempotency.tombstone(id);
        return result;
      }

      const sources = composeService.attachmentSources(session.compose_id);
      // Compose attachment material lives under an opaque `ha_<id>` storage
      // name, so the path basename is NOT the user's filename. Pass the
      // descriptor so staging keeps the original name and MIME for upload and
      // post-send materialization binding.
      stage = sources.length
        ? stageAttachments(sources.map((source) => ({
          path: source.path,
          filename: source.filename,
          mediaType: source.media_type,
        })))
        : { stageDir: null, attachments: [], manifest: [] };
      if (!targeted) await transport.init();
      const sendOptions = {
        to: session.to,
        cc: session.cc,
        bcc: session.bcc,
        subject: session.subject,
        html: session.html_body,
        attachments: stage.attachments,
      };
      if (replyTo) sendOptions.replyTo = replyTo;
      const deliveryStartedAt = performance.now();
      sendResult = await transport.sendMail({
        ...sendOptions,
      });
      serverAccepted = true;
      const acceptedAt = performance.now();

      // Apply the budgets to read-only work once Coremail has accepted the send.
      verification = await verifyDelivery({
        session: transport,
        sendResult,
        userHtml: session.html_body,
        replyTo,
        targetMessage,
        signal: AbortSignal.timeout(SEND_READBACK_TIMEOUT_MS),
        threadTimeoutMs: SEND_THREAD_LOOKUP_TIMEOUT_MS,
      });
      const verifiedAt = performance.now();
      let persisted = null;
      let attachmentMaterialization;
      try {
        if (verification.message || verification.ok) {
          persisted = persistObserved(db, {
            message: verification.message,
            serverThread: verification.serverThread?.ok ? verification.serverThread : null,
            serverApiMids: [replyTo, verification.sentServerMid, verification.sentMid, sendResult?.mid],
            replyTo,
            markReplyTarget: Boolean(replyTo),
          });
        }
        attachmentMaterialization = await materializeAttachments({
          transport,
          verification,
          sentMid: sendResult?.mid,
          sources: stage.manifest,
          uploadedAttachments: sendResult?.uploadedAttachments,
          persisted,
        });
      } catch {
        attachmentMaterialization = pendingAttachmentMaterialization(sources, "local_persistence_failed");
      }

      const replyTarget = persisted?.replyTarget ?? (replyTo ? settleReplyTargetAfterSend(db, { replyTo }) : null);
      const composed = composeVerifiedStatus({ verification, attachmentMaterialization });
      const resultStatus = composed.status === "OK" ? "sent_verified" : "sent_unverified";
      const finished = composeService.finishSend(session.compose_id, claim.send_id, {
        status: resultStatus,
        serverAccepted: true,
        sentApiMid: verification.sentMid || sendResult?.mid || null,
        sentRfcMessageId: verification.message?.messageId || null,
        verification: publicVerification(verification),
        result: {
          ...publicTransportResult(sendResult),
          attachment_materialization: attachmentMaterialization,
          persisted: Boolean(persisted),
          reply_target: publicReplyTarget(replyTarget),
          thread_index_pending: verification.threadIndexPending === true,
          phase_ms: {
            prepare: Math.round(deliveryStartedAt - startedAt),
            coremail_send: Math.round(acceptedAt - deliveryStartedAt),
            readback: verification.readbackMs ?? Math.round(verifiedAt - acceptedAt),
            thread_lookup: verification.threadLookupMs ?? 0,
            finalize: Math.round(performance.now() - verifiedAt),
          },
        },
      });
      const response = completeResult(finished);
      idempotency.complete(id, { response, resultId: claim.send_id, resultType: "human_compose_send" });
      return response;
    } catch (error) {
      if (!claim?.send_id) {
        idempotency.tombstone(id);
        throw error;
      }
      if (serverAccepted) {
        const finished = composeService.finishSend(session.compose_id, claim.send_id, {
          status: "sent_unverified",
          serverAccepted: true,
          sentApiMid: verification?.sentMid || sendResult?.mid || null,
          sentRfcMessageId: verification?.message?.messageId || null,
          verification: publicVerification(verification || { ok: false, attempts: 0, failures: ["post_send_processing_failed"] }),
          result: { ...publicTransportResult(sendResult), attachment_materialization: null },
          errorCode: "COMPOSE_SENT_UNVERIFIED",
          errorMessage: errorMessage(error),
        });
        const response = completeResult(finished);
        idempotency.complete(id, { response, resultId: claim.send_id, resultType: "human_compose_send" });
        return response;
      }
      const response = finishFailure(session.compose_id, claim.send_id, error);
      idempotency.complete(id, { response, resultId: claim.send_id, resultType: "human_compose_send" });
      return response;
    } finally {
      if (stage?.stageDir) {
        // Re-verification uses the immutable compose snapshot.
        try { cleanupStage(stage.stageDir); } catch { /* cleanup cannot change the delivery result */ }
      }
    }
  }

  function getSendAttempt({ composeId, sendId } = {}) {
    const session = composeService.getSession(composeId);
    const attempt = composeService.getSendAttempt(composeId, sendId);
    return completeResult({ session, attempt });
  }

  async function verify({ composeId, sendId } = {}) {
    const context = composeSendContext(composeService, composeId);
    const session = context.session;
    const intent = context.intent || { mode: "new", replyToApiMid: null, replyTargetRfcMessageId: null };
    let current = composeService.getSendAttempt(composeId, sendId);
    if (current.status !== "sent_unverified") return completeResult({ session, attempt: current });
    if (!current.sent_api_mid) throw sendError("COMPOSE_VERIFY_IDENTITY_MISSING", "缺少已发送邮件标识，无法重新核验", 409, undefined, false);
    const transport = sessionFactory();
    try {
      await transport.init();
      const targeted = isTargetedIntent(intent);
      const replyTo = targeted ? intent.replyToApiMid : null;
      const targetMessage = targeted ? await readBoundReplyTarget(transport, intent) : null;
      const verification = await verifyDelivery({
        session: transport,
        sendResult: { mid: current.sent_api_mid },
        userHtml: session.html_body,
        replyTo,
        targetMessage,
      });
      // Another verifier can finish and release the attachment snapshot while this read is in flight.
      const latest = getSendAttempt({ composeId, sendId });
      if (latest.status === "sent_verified") return latest;
      current = latest.attempt;
      let persisted = null;
      let attachmentMaterialization = current.result?.attachment_materialization ?? (
        session.attachments.length
          ? pendingAttachmentMaterialization(session.attachments, "readback_unavailable")
          : completeAttachmentMaterialization()
      );
      if (verification.message || verification.ok) {
        persisted = persistObserved(db, {
          message: verification.message,
          serverThread: verification.serverThread?.ok ? verification.serverThread : null,
          serverApiMids: [replyTo, verification.sentServerMid, verification.sentMid, current.sent_api_mid],
          replyTo,
          markReplyTarget: Boolean(replyTo),
        });
        if (attachmentMaterialization.status !== "ready") {
          const sources = composeService.attachmentSources(composeId).map((source, index) => ({
            ...source,
            index,
            mediaType: source.media_type,
          }));
          attachmentMaterialization = await materializeAttachments({
            transport,
            verification,
            sentMid: current.sent_api_mid,
            sources,
            uploadedAttachments: current.result?.uploadedAttachments,
            persisted,
          });
        }
      }
      const composed = composeVerifiedStatus({ verification, attachmentMaterialization });
      const resultStatus = composed.ok ? "sent_verified" : "sent_unverified";
      const reconciled = composeService.reconcileSend(composeId, sendId, {
        status: resultStatus,
        serverAccepted: true,
        sentApiMid: verification.sentMid || current.sent_api_mid,
        sentRfcMessageId: verification.message?.messageId || current.sent_rfc_message_id,
        verification: publicVerification(verification),
        result: {
          ...(current.result || {}),
          attachment_materialization: attachmentMaterialization,
          persisted: Boolean(persisted),
          reply_target: publicReplyTarget(persisted?.replyTarget) ?? publicReplyTarget(current.result?.reply_target),
          thread_index_pending: verification.threadIndexPending === true,
        },
        errorCode: resultStatus === "sent_verified" ? null : "COMPOSE_SENT_UNVERIFIED",
        errorMessage: resultStatus === "sent_verified" ? null : "只读回读仍未完成",
      });
      return completeResult(reconciled);
    } catch (error) {
      const latest = getSendAttempt({ composeId, sendId });
      if (latest.status === "sent_verified") return latest;
      if (error instanceof WorkspaceError
        && (error.code === "COMPOSE_REPLY_TARGET_CHANGED" || error.code === "COMPOSE_REPLY_TARGET_UNAVAILABLE")) {
        throw error;
      }
      throw sendError("COMPOSE_VERIFY_FAILED", "重新核验失败，请稍后重试；不会重复发送", 503, undefined, true);
    }
  }

  return Object.freeze({ send, verify, getSendAttempt });
}
