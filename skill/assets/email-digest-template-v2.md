---
type: email-digest
template_version: 2
date: {{DATE}}
pipeline: daily
run_id: {{RUN_ID}}
batch_seq: {{BATCH_SEQ}}
source: local-db
index_start: {{INDEX_START}}
index_end: {{INDEX_END}}
email_ids: [{{EMAIL_IDS}}]
total: {{TOTAL}}
p0: {{P0}}
p1: {{P1}}
p2: {{P2}}
risk_count: {{RISK_COUNT}}
action_count: {{ACTION_COUNT}}
gap_count: {{GAP_COUNT}}
depth: {{DEPTH}}
tags:
  - 邮件
  - 邮件/日报
---

> [!summary] {{DATE}} 共 {{TOTAL}} 封（🔴 {{P0}} · 🟡 {{P1}} · ⚪ {{P2}}）— {{HEADLINE}}

{{ACTIONS_SECTION}}
{{P0_SECTION}}
{{P1_SECTION}}
{{CONNECTIONS_SECTION}}
{{P2_SECTION}}
