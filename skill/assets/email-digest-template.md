---
type: email-digest
date: {{DATE}}
pipeline: daily
run_id: {{RUN_ID}}
source: local-db
index_start: {{INDEX_START}}
index_end: {{INDEX_END}}
email_ids: [{{EMAIL_IDS}}]
total: {{TOTAL}}
p0: {{P0}}
p1: {{P1}}
p2: {{P2}}
depth: {{DEPTH}}
tags:
  - 邮件
---

> [!summary] {{DATE}} 共 {{TOTAL}} 封（P0:{{P0}} P1:{{P1}} P2:{{P2}}）— {{SUMMARY_TITLE}}

{{ACTIONS_SECTION}}
{{P0_SECTION}}
{{P1_SECTION}}
{{P2_SECTION}}
