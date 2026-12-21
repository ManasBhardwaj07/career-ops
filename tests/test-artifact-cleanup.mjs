import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const output = resolve('output');
mkdirSync(output, { recursive: true });
const root = mkdtempSync(join(output, 'test-cleanup-'));
process.env.CAREER_OPS_TEST = '1';
process.env.JOB_AGENT_DB_PATH = join(root, 'isolated.db');
const { cleanupArtifacts } = await import('../scripts/cleanup-artifacts.mjs');
const db = new DatabaseSync(process.env.JOB_AGENT_DB_PATH);
const old = new Date(Date.now() - 10 * 86400000);
function fixture(relativePath, contents = 'test artifact', stale = true) {
    const path = join(root, relativePath);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
    if (stale) utimesSync(path, old, old);
    return relativePath;
}
try {
    db.exec('CREATE TABLE resume_versions(file_path, html_path); CREATE TABLE applications(review_packet_path, report_path, execution_metadata_json);');
    const pdf = fixture('output/resumes/registered.pdf', 'shared bytes');
    const tex = fixture('output/resumes/registered.tex');
    const review = fixture('output/review-packets/app_pending.md');
    const packet = fixture('output/review-packets/app_pending.json');
    const receipt = fixture('output/screenshots/app_confirmation.png');
    const activeScreen = fixture('output/screenshots/app_pending_dryrun.png');
    const cover = fixture('output/cover-letters/active.pdf');
    const unique = fixture('output/resumes/unique.pdf', 'one copy');
    const recent = fixture('output/screenshots/recent.png', 'new', false);
    const testDb = fixture('data/test_active.db');
    const testWal = fixture('data/test_active.db-wal', 'live sidecar', false);
    db.prepare('INSERT INTO resume_versions VALUES (?, ?)').run(pdf, tex);
    db.prepare('INSERT INTO applications VALUES (?, ?, ?)').run(review, null, JSON.stringify({ screenshotPath: activeScreen, coverLetterPath: cover }));
    const removable = [
        fixture('output/resumes/copy.pdf', 'shared bytes'),
        fixture('output/resumes/unreferenced.tex'),
        fixture('output/screenshots/obsolete.png'),
        fixture('output/test_audit/stale.txt'),
        fixture('data/test_abandoned.db'),
        fixture('data/test_abandoned.db-shm'),
        fixture('debug.log'),
        fixture('output/cover-letters/expired.pdf')
    ];
    const dryRun = cleanupArtifacts({ root, db });
    assert.equal(dryRun.planned, removable.length);
    assert(removable.every(path => existsSync(join(root, path))));
    const applied = cleanupArtifacts({ root, db, apply: true });
    assert.equal(applied.removed, removable.length);
    assert(removable.every(path => !existsSync(join(root, path))));
    const preserved = [cover, pdf, tex, review, packet, receipt, activeScreen, unique, recent, testDb, testWal];
    assert(preserved.every(path => existsSync(join(root, path))));
    assert.equal(cleanupArtifacts({ root, db, apply: true }).planned, 0);
    console.log('PASS: cleanup planning, reference protection, age, byte-identical copies, and idempotent apply');
} finally {
    db.close();
    if (dirname(root) === output) rmSync(root, { recursive: true });
}
