/**
 * Fix P2 table notes in obsidian-output .md files.
 * Reads agent-briefing.json for email subject+text, generates semantic notes.
 * Replaces truncated "各位领导..." notes with meaningful one-liners.
 */
import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { paths } from "../src/paths.js";

const DATA = paths.data;
const OUT = paths.obsidianOut;

const briefing = JSON.parse(readFileSync(resolve(DATA, "agent-briefing.json"), "utf-8"));

// Build subject -> email map for quick lookup
const emailMap = new Map();
for (const e of briefing.emails) {
  emailMap.set(e.subject, e);
}

function generateNote(subject, from, text, level) {
  // For P0/P1 with no text, return based on subject
  if (!text || text.trim().length < 10) {
    // Try to infer from subject
    if (subject.includes("分布式缓存")) return "分布式缓存平台治理报告，基础设施运维常规知悉";
    if (subject.includes("InfoQ")) return "InfoQ技术资讯周报，含行业技术动态";
    return "无正文内容，需查看附件了解详情";
  }
  
  const t = text.trim();
  
  // Extract meaningful first sentence, skip greetings
  const lines = t.split('\n').map(l => l.trim()).filter(l => l.length > 0 && !l.match(/^[一二三四五六七八九十]+[、.]/));
  const contentLines = lines.filter(l => 
    !l.startsWith('各位') && 
    !l.startsWith('大家好') && 
    !l.startsWith('您好') &&
    !l.startsWith('致') && 
    !l.startsWith('礼') &&
    l.length > 5
  );
  
  if (contentLines.length === 0) return "常规通知邮件，详见附件";
  
  // Take first substantive line and clean it
  let note = contentLines[0].replace(/\s+/g, ' ').trim();
  if (note.length > 60) note = note.slice(0, 57) + '...';
  
  return note;
}

let fixed = 0;

const files = readdirSync(OUT).filter(f => f.endsWith('.md'));
for (const f of files) {
  const path = resolve(OUT, f);
  let content = readFileSync(path, 'utf-8');
  
  // Extract date from frontmatter
  const dateMatch = content.match(/date:\s*(\d{4}-\d{2}-\d{2})/);
  if (!dateMatch) continue;
  const date = dateMatch[1];
  
  // Find P2 table section
  const p2Match = content.match(/## ⚪ P2\n\n(\|[\s\S]*?)(?=\n## |$)/);
  if (!p2Match) continue;
  
  const p2Section = p2Match[1];
  const rows = p2Section.split('\n').filter(l => l.startsWith('|') && !l.includes('#'));
  
  if (rows.length <= 2) continue; // Only header + separator
  
  let modified = false;
  const newRows = rows.map((row, idx) => {
    // Skip header and separator rows
    if (idx < 2) return row;
    
    const parts = row.split('|').map(p => p.trim());
    // parts: ['', '#', '主题', '发件人', '备注', '']
    if (parts.length < 5) return row;
    
    const note = parts[4];
    const subject = parts[2];
    
    // Check if note needs fixing
    const isBad = !note || 
      note.startsWith('各位领导') || 
      note.startsWith('首席') || 
      note.startsWith('全体') ||
      note.startsWith('各') && note.includes('同事') ||
      note.length === 0 ||
      note.length > 80;
    
    if (!isBad) return row;
    
    // Find email in briefing
    let email = emailMap.get(subject);
    if (!email) {
      // Try partial match
      for (const [k, v] of emailMap) {
        if (k.includes(subject.slice(0, 10)) || subject.includes(k.slice(0, 10))) {
          email = v; break;
        }
      }
    }
    
    if (email) {
      const newNote = generateNote(email.subject, email.from, email.text, email.level);
      parts[4] = ' ' + newNote + ' ';
      modified = true;
      return parts.join('|');
    }
    
    return row;
  });
  
  if (modified) {
    const newP2Section = newRows.join('\n');
    content = content.replace(p2Match[1], newP2Section);
    writeFileSync(path, content, 'utf-8');
    fixed++;
    console.log(`Fixed: ${f}`);
  }
}

console.log(`\nTotal fixed: ${fixed} files`);
