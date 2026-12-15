-- Keep source policy storage aligned with the career-surface resolver.
BEGIN IMMEDIATE;

CREATE TABLE source_policies_next (
    id TEXT PRIMARY KEY,
    company_id TEXT NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
    source_type TEXT NOT NULL CHECK (source_type IN (
        'greenhouse', 'lever', 'ashby', 'workday', 'smartrecruiters',
        'workable', 'recruitee', 'search', 'sitemap', 'crawler', 'custom'
    )),
    endpoint TEXT NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT 1,
    policy_approved_at TEXT,
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    discovery_permitted BOOLEAN DEFAULT 1,
    public_nav_permitted BOOLEAN DEFAULT 1,
    feed_access_permitted BOOLEAN DEFAULT 1,
    authenticated_permitted BOOLEAN DEFAULT 0,
    autofill_permitted BOOLEAN DEFAULT 0,
    submission_permitted BOOLEAN DEFAULT 0,
    notes TEXT,
    UNIQUE(company_id, source_type, endpoint)
);

INSERT INTO source_policies_next (
    id, company_id, source_type, endpoint, enabled, policy_approved_at, created_at,
    discovery_permitted, public_nav_permitted, feed_access_permitted,
    authenticated_permitted, autofill_permitted, submission_permitted, notes
)
SELECT
    id, company_id, source_type, endpoint, enabled, policy_approved_at, created_at,
    discovery_permitted, public_nav_permitted, feed_access_permitted,
    authenticated_permitted, autofill_permitted, submission_permitted, notes
FROM source_policies;

DROP TABLE source_policies;
ALTER TABLE source_policies_next RENAME TO source_policies;

CREATE INDEX idx_source_policies_company ON source_policies(company_id);
CREATE INDEX idx_source_policies_enabled ON source_policies(enabled);

INSERT INTO schema_migrations (version, name) VALUES ('014', 'source_policy_native_adapters');

COMMIT;
