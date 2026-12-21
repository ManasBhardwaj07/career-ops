BEGIN IMMEDIATE;

CREATE TABLE IF NOT EXISTS recruiter_email_proposals (
    id TEXT PRIMARY KEY,
    email_hash TEXT NOT NULL UNIQUE,
    application_id TEXT REFERENCES applications(id) ON DELETE SET NULL,
    company_name TEXT,
    job_title TEXT,
    sender TEXT,
    subject TEXT,
    received_at TEXT,
    current_outcome TEXT,
    proposed_outcome TEXT NOT NULL,
    confidence REAL,
    matched_snippets_json TEXT NOT NULL DEFAULT '[]',
    requires_user_confirmation INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'PENDING_USER_CONFIRMATION'
        CHECK (status IN ('PENDING_USER_CONFIRMATION', 'CONFIRMED', 'REJECTED')),
    created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_recruiter_email_proposals_status
    ON recruiter_email_proposals(status, created_at);
CREATE INDEX IF NOT EXISTS idx_recruiter_email_proposals_application
    ON recruiter_email_proposals(application_id, status);

INSERT OR IGNORE INTO schema_migrations (version, name, applied_at)
VALUES ('015', 'recruiter_email_proposals', CURRENT_TIMESTAMP);

COMMIT;
