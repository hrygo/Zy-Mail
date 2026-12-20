import { readFileSync, writeFileSync } from 'node:fs';
let s = readFileSync('.tmp-pipeline-wire.mjs', 'utf8');
s = s.replace("while (end < lines.length && lines[end].trim() !== '}') end += 1;", "while (end < lines.length && lines[end] !== '}') end += 1;");
s = s.replace("    '  COORDINATE_LIMITS, DAILY_HANDOFF_PAGE_BYTES, DAILY_SEALED_STATES,'", "    '  DAILY_HANDOFF_PAGE_BYTES, DAILY_SEALED_STATES,'");
writeFileSync('.tmp-pipeline-wire.mjs', s);
console.log('script fixed');