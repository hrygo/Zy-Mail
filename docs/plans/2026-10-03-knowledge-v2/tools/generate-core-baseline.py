#!/usr/bin/env python3
"""Generate the retained 44-table baseline from the checked-in audit snapshot.
No database is opened or modified. Run from anywhere; output is in ../sql.
"""
from pathlib import Path
import json
import re
root = Path(__file__).resolve().parents[1]
audit = json.loads((root/'evidence/baseline-schema.json').read_text())
domain = set(json.loads((root/'evidence/table-reference-map.json').read_text())['domain_tables'])
retained = {t['name'] for t in audit['tables'] if t['name'] not in domain and not t['name'].startswith('sqlite_')}
assert len(domain) == 38 and len(retained) == 44
objects = [o for o in audit['objects'] if o['tbl_name'] in retained and o['sql'] and o['type'] in ('table','index','trigger','view')]
order = {'table': 0, 'index': 1, 'view': 2, 'trigger': 3}
objects.sort(key=lambda o: (order[o['type']], o['name']))
parts = ['-- Generated retained core baseline. New database only.\n-- attachments.source_id -> source_version_id; source-head FK -> immutable source-version FK.\n']
for o in objects:
    sql = o['sql']
    if o['tbl_name'] == 'attachments':
        sql = re.sub(r'\bsource_id\b', 'source_version_id', sql).replace('workspace_sources', 'knowledge_sources')
    # Other removed-domain references must be reviewed instead of silently copied.
    for name in domain - {'knowledge_entries','knowledge_revisions','workspace_resources','workspace_events'}:
        if name in sql:
            raise ValueError(f"Unreviewed removed-table reference: {o['name']} -> {name}")
    parts.append(sql.rstrip(';') + ';\n')
parts.append("INSERT INTO schema_migrations (id,applied_at,checksum,app_version) VALUES ('v2-0001-baseline','2026-10-03T00:00:00.000Z','REFERENCE_ONLY_REPLACE_WITH_BUILD_SHA256','2.0.0-reference');\nPRAGMA user_version = 2000;\n")
(root/'sql/core-v2-baseline.sql').write_text('\n'.join(parts))
(root/'evidence/retained-core-tables.json').write_text(json.dumps(sorted(retained), indent=2)+'\n')
print(f'Generated {len(retained)} retained tables; checksum/app-version are build-time reference markers.')
