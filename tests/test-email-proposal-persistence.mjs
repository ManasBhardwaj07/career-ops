import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { existsSync, unlinkSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const dbPath = resolve('data/test_email_proposal_persistence.db');
process.env.CAREER_OPS_TEST = '1';
process.env.JOB_AGENT_DB_PATH = dbPath;
mkdirSync(resolve('data'), { recursive: true });
for (const suffix of ['', '-wal', '-shm']) {
    const path = dbPath + suffix;
    if (existsSync(path)) unlinkSync(path);
}

const { getDb, closeDb } = await import('../db/db.mjs');
const { runMigrations } = await import('../db/migrate.js');
const repo = await import('../db/repo.mjs');
const email = await import('../tracking/email-ingest.mjs');

let db = getDb();
runMigrations(db, { quiet: true });
repo.upsertCompany({
    id: 'company-email-persistence-fixture',
    name: 'PersistenceCo',
    domain: 'persistenceco.example',
    lifecycle_status: 'APPROVED',
    policy_status: 'permitted'
});
repo.upsertJobPosting({
    id: 'job-email-persistence-fixture',
    company_id: 'company-email-persistence-fixture',
    title: 'Backend Software Engineer',
    location: 'Bengaluru, India',
    job_url: 'https://persistenceco.example/jobs/backend-engineer',
    description: 'Backend engineering role.',
    source: 'test_fixture',
    status: 'active'
});
repo.createApplication({
    id: 'app_email_persistence_fixture',
    job_id: 'job-email-persistence-fixture',
    company_id: 'company-email-persistence-fixture',
    state: 'CONFIRMED',
    recruitment_outcome: 'applied'
});

test('email proposals persist and deduplicate across a database reopen', () => {
    const incoming = {
        from: 'recruiter@persistenceco.example',
        subject: 'Interview invitation for Backend Software Engineer',
        receivedAt: '2026-12-15T08:00:00Z',
        body: 'We would like to schedule an interview for your Backend Software Engineer application.'
    };
    const first = email.ingestRecruiterEmail(db, incoming);
    assert.equal(first.status, 'PENDING_USER_CONFIRMATION');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recruiter_email_proposals').get().n, 1);

    closeDb();
    db = getDb();
    const duplicate = email.ingestRecruiterEmail(db, incoming);
    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.is_duplicate, true);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recruiter_email_proposals').get().n, 1);

    const result = email.resolveOutcomeProposal(db, first.id, 'confirm');
    assert.equal(result.status, 'CONFIRMED');
    assert.equal(db.prepare('SELECT recruitment_outcome FROM applications WHERE id = ?').get('app_email_persistence_fixture').recruitment_outcome, 'interview');
    assert.equal(db.prepare('SELECT status FROM recruiter_email_proposals WHERE id = ?').get(first.id).status, 'CONFIRMED');
    assert.throws(() => email.resolveOutcomeProposal(db, first.id, 'confirm'), /already CONFIRMED/);
});

test('dry-run previews do not persist proposals and rejection is durable', () => {
    const preview = email.ingestRecruiterEmail(db, {
        from: 'talent@persistenceco.example',
        subject: 'Assessment invitation',
        body: 'Please complete the coding assessment for Backend Software Engineer.'
    }, { dryRun: true });
    assert.equal(preview.status, 'PENDING_USER_CONFIRMATION');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM recruiter_email_proposals').get().n, 1);

    const stored = email.ingestRecruiterEmail(db, {
        from: 'talent@persistenceco.example',
        subject: 'Assessment invitation',
        body: 'Please complete the coding assessment for Backend Software Engineer.'
    });
    assert.equal(stored.is_duplicate, false);
    email.resolveOutcomeProposal(db, stored.id, 'reject');
    assert.equal(db.prepare('SELECT status FROM recruiter_email_proposals WHERE id = ?').get(stored.id).status, 'REJECTED');
});

test('RFC822 literal hash is computed from exact bytes for BODY.PEEK deduplication', () => {
    const raw = Buffer.from('From: recruiter@persistenceco.example\r\nSubject: Update\r\n\tfor Backend Engineer\r\nDate: Tue, 15 Dec 2026 08:00:00 +0000\r\n\r\nWe received your application.\r\n', 'utf8');
    const parsed = email.parseEmlMessage(raw);
    const expected = crypto.createHash('sha256').update(raw).digest('hex');
    assert.equal(parsed.rawMessageSha256, expected);
    assert.equal(email.computeEmailHash(parsed), expected);
    assert.equal(parsed.subject, 'Update for Backend Engineer');
});

test.after(() => {
    closeDb();
    for (const suffix of ['', '-wal', '-shm']) {
        const path = dbPath + suffix;
        if (existsSync(path)) unlinkSync(path);
    }
});
