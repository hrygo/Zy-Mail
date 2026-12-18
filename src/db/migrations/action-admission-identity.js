export const ACTION_ADMISSION_IDENTITY_SQL=`
ALTER TABLE action_items ADD COLUMN admission_key TEXT CHECK(admission_key IS NULL OR (length(admission_key)=71 AND admission_key GLOB 'sha256:*'));
ALTER TABLE action_items ADD COLUMN outcome TEXT;
DROP INDEX idx_action_email_desc_uniq;
CREATE UNIQUE INDEX idx_action_email_desc_uniq ON action_items(email_id,substr(description,1,100)) WHERE admission_key IS NULL;
CREATE UNIQUE INDEX idx_action_admission_uniq ON action_items(email_id,admission_key) WHERE admission_key IS NOT NULL;
CREATE TRIGGER action_admission_identity_immutable BEFORE UPDATE OF admission_key ON action_items
WHEN OLD.admission_key IS NOT NULL AND NEW.admission_key IS NOT OLD.admission_key
BEGIN SELECT RAISE(ABORT,'ACTION_ADMISSION_IDENTITY_IMMUTABLE'); END;
`;
const normalized=value=>String(value??'').replace(/\s+/g,'').toLowerCase();
export const actionAdmissionIdentityMigration=Object.freeze({id:'v2-002-action-admission-identity',
  checksum:'sha256:17e4dcab574d0cb8a5615e3e41e3ed1c3540d0c95ad272ca2900e2f3fad58c10',up:db=>db.exec(ACTION_ADMISSION_IDENTITY_SQL),
  verify:db=>{
    const columns=db.prepare('PRAGMA table_info(action_items)').all();
    const sql=name=>normalized(db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name=?").get(name)?.sql);
    return {ok:['admission_key','outcome'].every(name=>columns.some(c=>c.name===name))
      &&sql('idx_action_email_desc_uniq')===normalized('CREATE UNIQUE INDEX idx_action_email_desc_uniq ON action_items(email_id,substr(description,1,100)) WHERE admission_key IS NULL')
      &&sql('idx_action_admission_uniq')===normalized('CREATE UNIQUE INDEX idx_action_admission_uniq ON action_items(email_id,admission_key) WHERE admission_key IS NOT NULL')
      &&Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='action_admission_identity_immutable'").get())};
  },
});
