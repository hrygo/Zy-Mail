#!/usr/bin/env python3
"""Validate the design package, not product completion. Never opens user DBs."""
from pathlib import Path
import json
from jsonschema import Draft7Validator, FormatChecker
from referencing import Registry, Resource
R=Path(__file__).resolve().parents[1]
all_json={str(p.relative_to(R)):json.loads(p.read_text()) for p in R.rglob('*.json')}
schemas=[v for k,v in all_json.items() if k.startswith('contracts/') and k.endswith('.schema.json')]
registry=Registry().with_resources((s['$id'],Resource.from_contents(s)) for s in schemas)
for s in schemas: Draft7Validator.check_schema(s)
byid={s['$id']:s for s in schemas}
B='https://zymail.local/knowledge-v2/'
Draft7Validator(byid[B+'write.schema.json'],registry=registry,format_checker=FormatChecker()).validate(all_json['contracts/example-create.json'])
# Resolve every reference locally even if the example did not exercise a branch.
def refs(v):
 if isinstance(v,dict):
  if '$ref' in v: yield v['$ref']
  for z in v.values():yield from refs(z)
 elif isinstance(v,list):
  for z in v:yield from refs(z)
for s in schemas+[all_json['contracts/tools-manifest.json']]:
 for u in refs(s):
  if not u.startswith('#'): assert u.split('#')[0] in byid, f'Unresolved reference: {u}'
tasks=all_json['tasks.json']['tasks'];assert len(tasks)==32
bytask={t['id']:t for t in tasks};assert len(bytask)==32
seen=set();pending=set(bytask)
while pending:
 ready={k for k in pending if set(bytask[k]['depends_on'])<=seen}
 assert ready,'Task DAG cycle or missing dependency'
 seen|=ready;pending-=ready
assert all(t['status']=='not_started' for t in tasks),'Reference package must not claim product implementation completed'
sc=all_json['scenarios.json']['scenarios'];assert len(sc)==80 and len({s['id'] for s in sc})==80
assert all(s['owner_task'] in bytask and s['status']=='not_run' and s['required'] for s in sc)
a=all_json['acceptance.json'];assert a['ready_to_ship'] is False and all(x['status']=='not_run' for x in a['gates'])
old=set(all_json['evidence/table-reference-map.json']['domain_tables']);assert len(old)==38
mapping=(R/'02-数据模型与迁移映射.md').read_text()
assert all(f'| {t} |' in mapping for t in old),'Incomplete 38-table mapping'
assert len(all_json['evidence/public-surface-inventory.json']['workspace_routes'])==33
assert len(all_json['evidence/baseline-schema.json']['applied_ids'])==31
assert all(x['reproduced'] for x in all_json['evidence/baseline-reproductions.json']['tests'])
assert all(x['status']=='passed' for x in all_json['evidence/schema-smoke-results.json']['tests'])
result={'artifact_kind':'reference_kit_validation','status':'passed','json_files_checked':len(all_json),'json_schemas_checked':len(schemas),'example_create_valid':True,'all_schema_refs_local':True,'task_dag_nodes':32,'task_dag_acyclic':True,'required_scenarios':80,'old_tables_mapped':38,'workspace_routes_inventoried':33,'product_implementation_completed':False,'production_migration_performed':False}
(R/'evidence/kit-validation.json').write_text(json.dumps(result,ensure_ascii=False,indent=2)+'\n')
print(json.dumps(result,ensure_ascii=False,indent=2))
