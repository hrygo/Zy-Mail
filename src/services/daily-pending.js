import { acquireMaintenanceLock, isPersistentDatabase, releaseMaintenanceLock } from "./maintenance-lock.js";

function list(value) { try { const parsed = JSON.parse(value); return Array.isArray(parsed) ? parsed : null; } catch { return null; } }
export function loadPendingInbound(db) {
  return db.prepare("SELECT id,message_id,subject,from_addr,from_name,to_addr,cc_addr,date,text_body,thread_id,to_list,cc_list,in_reply_to,references_hdr,is_read,source FROM emails WHERE direction='inbound' AND archived_at IS NULL ORDER BY date,id").all()
    .map((r) => {
      const toList = list(r.to_list), ccList = list(r.cc_list);
      const attachments = db.prepare("SELECT filename,mime_type,size FROM attachments WHERE email_id=? ORDER BY id").all(r.id).map((a) => ({ filename: a.filename, mimeType: a.mime_type, size: a.size }));
      return { message_id:r.message_id,subject:r.subject,from:r.from_name ? r.from_name + " <" + r.from_addr + ">" : r.from_addr,from_addr:r.from_addr,to:toList?.join(", ") || r.to_addr || "",cc:ccList?.join(", ") || r.cc_addr || "",to_list:toList,cc_list:ccList,date:r.date,text:r.text_body || "",thread_id:r.thread_id,in_reply_to:r.in_reply_to,references_hdr:r.references_hdr,is_read:r.is_read,source:r.source,attachments };
    });
}
export function archiveBriefingEmails(db, ids, archivedAt = new Date().toISOString()) {
  const unique = [...new Set((ids || []).filter(Boolean))]; let changes = 0;
  if (unique.length === 0) return { changes, archivedAt };
  const locked = isPersistentDatabase(db);
  if (locked) acquireMaintenanceLock({ label: "archive briefing emails" });
  try {
    for (let i=0;i<unique.length;i+=500) { const chunk=unique.slice(i,i+500), p=chunk.map(()=>"?").join(","); changes += db.prepare("UPDATE emails SET archived_at=? WHERE direction='inbound' AND archived_at IS NULL AND message_id IN ("+p+")").run(archivedAt,...chunk).changes; }
    return { changes, archivedAt };
  } finally {
    if (locked) releaseMaintenanceLock();
  }
}
