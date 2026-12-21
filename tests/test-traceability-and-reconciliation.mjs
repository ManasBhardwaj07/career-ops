import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const dbPath = resolve('data/test_traceability_reconciliation.db');
const fixtureDir = resolve('output/test-traceability-fixture');
process.env.CAREER_OPS_TEST = '1';
process.env.JOB_AGENT_DB_PATH = dbPath;
mkdirSync(resolve('data'), { recursive: true });
for (const suffix of ['', '-wal', '-shm']) {
    const path = dbPath + suffix;
    if (existsSync(path)) unlinkSync(path);
}
rmSync(fixtureDir, { recursive: true, force: true });
mkdirSync(fixtureDir, { recursive: true });

const { getDb, closeDb } = await import('../db/db.mjs');
const { runMigrations } = await import('../db/migrate.js');
const repo = await import('../db/repo.mjs');
const { exportApplicationsMarkdown } = await import('../tracking/export-tracker.mjs');
const { reconcileResumeDigests } = await import('../scripts/reconcile-resumes.mjs');
const { resolveCdpUrl } = await import('../application/cli.mjs');
const { isMatchingPortalPage } = await import('../application/browser/session.mjs');
const operationalTrackerPath = resolve('data/applications.md');
const trackerBytesBeforeTest = readFileSync(operationalTrackerPath);

const db = getDb();
runMigrations(db, { quiet: true });
repo.upsertCompany({ id: 'company-trace-fixture', name: 'TraceFixture', domain: 'tracefixture.example', lifecycle_status: 'APPROVED', policy_status: 'permitted' });
repo.upsertJobPosting({
    id: 'job-trace-fixture', company_id: 'company-trace-fixture', title: 'Backend Software Engineer',
    location: 'Bengaluru, India', job_url: 'https://tracefixture.example/jobs/backend',
    description: 'Backend software engineering role.', source: 'test_fixture', status: 'active'
});

const pdfPath = resolve(fixtureDir, 'resume fixture.pdf');
const pdfBytes = Buffer.from('%PDF-1.4\nfixture bytes\n%%EOF\n');
writeFileSync(pdfPath, pdfBytes);
const expectedHash = crypto.createHash('sha256').update(pdfBytes).digest('hex');
const resumeId = repo.insertResumeVersion({
    job_id: 'job-trace-fixture', format: 'pdf', file_path: pdfPath, page_count: 1,
    variant_label: 'test', tailoring_facts_json: { pdf_sha256: expectedHash }
});
repo.createApplication({
    id: 'app_pdftrace_fixture', job_id: 'job-trace-fixture', company_id: 'company-trace-fixture',
    resume_version_id: resumeId, state: 'READY_FOR_REVIEW', source_origin: 'manual'
});

test('tracker includes the relative PDF path and complete SHA-256 digest', () => {
    const result = exportApplicationsMarkdown({ writeDisk: false, filter: { includeTestApps: true } });
    assert.match(result.markdown, /output\/test-traceability-fixture\/resume%20fixture\.pdf/);
    assert.ok(result.markdown.includes('](../output/test-traceability-fixture/resume%20fixture.pdf)'));
    assert.ok(result.markdown.includes(expectedHash));
    assert.ok(result.markdown.includes(resumeId));
});

test('test-mode default export does not overwrite the operational tracker', () => {
    const result = exportApplicationsMarkdown();
    assert.ok(result.markdown.startsWith('# Applications Tracker'));
    assert.deepEqual(readFileSync(operationalTrackerPath), trackerBytesBeforeTest);
});

test('resume digest audit is read-only and explicit backfill records provenance', () => {
    const missingHashId = repo.insertResumeVersion({
        job_id: 'job-trace-fixture', format: 'pdf', file_path: pdfPath, page_count: 1,
        variant_label: 'missing-hash', tailoring_facts_json: { source: 'fixture' }
    });
    const missingFileId = repo.insertResumeVersion({
        job_id: 'job-trace-fixture', format: 'pdf', file_path: resolve(fixtureDir, 'missing.pdf'),
        page_count: 1, variant_label: 'missing-file'
    });
    const audit = reconcileResumeDigests(db, { backfill: false });
    assert.equal(audit.hasHash, 1);
    assert.equal(audit.missingHashExistsOnDisk, 1);
    assert.equal(audit.missingHashNoFile, 1);
    assert.equal(db.prepare('SELECT tailoring_facts_json FROM resume_versions WHERE id = ?').get(missingHashId).tailoring_facts_json, '{"source":"fixture"}');

    const updated = reconcileResumeDigests(db, { backfill: true, now: '2026-12-15T00:00:00.000Z' });
    assert.equal(updated.backfilled, 1);
    const facts = JSON.parse(db.prepare('SELECT tailoring_facts_json FROM resume_versions WHERE id = ?').get(missingHashId).tailoring_facts_json);
    assert.equal(facts.pdf_sha256, expectedHash.toUpperCase());
    assert.equal(facts.digest_source, 'disk_reconciliation');
    assert.equal(facts.digest_backfilled_at, '2026-12-15T00:00:00.000Z');
    assert.ok(db.prepare('SELECT id FROM resume_versions WHERE id = ?').get(missingFileId));
});

test('CDP resolver honors explicit URLs and probes the local version endpoint', async () => {
    assert.equal(isMatchingPortalPage(
        'https://jobs.ashbyhq.com/company/role/application',
        'https://jobs.ashbyhq.com/company/role'
    ), true);
    assert.equal(isMatchingPortalPage(
        'https://jobs.ashbyhq.com/other-company/role/application',
        'https://jobs.ashbyhq.com/company/role'
    ), false);
    assert.equal(await resolveCdpUrl({ cdp: 'http://127.0.0.1:9444' }, { headless: false }), 'http://127.0.0.1:9444');
    assert.equal(await resolveCdpUrl({}, { headless: true }), null);

    const server = createServer((request, response) => {
        if (request.url === '/json/version') {
            response.writeHead(200, { 'content-type': 'application/json' });
            response.end(JSON.stringify({ webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/browser/test' }));
            return;
        }
        response.writeHead(404).end();
    });
    await new Promise((resolveListen, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolveListen);
    });
    try {
        const address = server.address();
        const url = `http://127.0.0.1:${address.port}`;
        assert.equal(await resolveCdpUrl({}, { headless: false, probeUrl: url, timeoutMs: 1000 }), url);
    } finally {
        await new Promise(resolveClose => server.close(resolveClose));
    }
});

test.after(() => {
    closeDb();
    for (const suffix of ['', '-wal', '-shm']) {
        const path = dbPath + suffix;
        if (existsSync(path)) unlinkSync(path);
    }
    rmSync(fixtureDir, { recursive: true, force: true });
});
