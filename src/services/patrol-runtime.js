import { createHash } from "node:crypto";
import { basename, resolve } from "node:path";

export function patrolAttachmentPath(root, messageId, remoteFilename) {
  const messageKey = createHash("sha256").update(String(messageId || "unknown")).digest("hex").slice(0, 24);
  const filename = basename(String(remoteFilename || "attachment").replaceAll("\\", "/")) || "attachment";
  const directory = resolve(root, messageKey);
  return { directory, filename, path: resolve(directory, filename) };
}

export async function scanPatrolMessages(session, fids) {
  const messages = [];
  const seenIds = new Set();
  await session.scanInboxPages({ fids, pageSize: 50, maxPages: 40 }, async (page) => {
    for (const message of page) {
      if (seenIds.has(message.id)) continue;
      messages.push(message);
      seenIds.add(message.id);
    }
  });
  return messages;
}
