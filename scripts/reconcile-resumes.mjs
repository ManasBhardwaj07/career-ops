#!/usr/bin/env node

/**
 * Read-only audit of registered resume PDF digests. Historical backfill is an
 * explicit operation and records that the digest came from current disk bytes.
 */
import crypto from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

export function reconcileResumeDigests(db, { backfill = false, now = new Date().toISOString() } = {}) {
    const rows = db.prepare(`
        SELECT id, format, file_path, tailoring_facts_json
        FROM resume_versions ORDER BY created_at, id
    `).all();
    const summary = {
        total: rows.length,
        hasHash: 0,
        missingHashExistsOnDisk: 0,
        missingHashNoFile: 0,
        invalidHash: 0,
        backfilled: 0,
        skippedInvalidPdf: 0,
        backfilledIds: []
    };
    const update = backfill ? db.prepare('UPDATE resume_versions SET tailoring_facts_json = ? WHERE id = ?') : null;

    for (const row of rows) {
        let facts = {};
        try {
            facts = row.tailoring_facts_json
                ? (typeof row.tailoring_facts_json === 'string' ? JSON.parse(row.tailoring_facts_json) : row.tailoring_facts_json)
                : {};
        } catch {
            facts = {};
        }

        const digest = facts?.pdf_sha256;
        if (digest !== undefined && digest !== null && digest !== '') {
            if (typeof digest === 'string' && /^[a-f0-9]{64}$/i.test(digest)) summary.hasHash++;
            else summary.invalidHash++;
            continue;
        }

        if (String(row.format || '').toLowerCase() !== 'pdf' || !row.file_path || !existsSync(resolve(row.file_path))) {
            summary.missingHashNoFile++;
            continue;
        }
        summary.missingHashExistsOnDisk++;
        if (!backfill) continue;

        const bytes = readFileSync(resolve(row.file_path));
        if (bytes.length < 5 || bytes.subarray(0, 5).toString('ascii') !== '%PDF-') {
            summary.skippedInvalidPdf++;
            continue;
        }
        const pdfSha256 = crypto.createHash('sha256').update(bytes).digest('hex').toUpperCase();
        const updatedFacts = {
            ...facts,
            pdf_sha256: pdfSha256,
            digest_source: 'disk_reconciliation',
            digest_backfilled_at: now
        };
        update.run(JSON.stringify(updatedFacts), row.id);
        summary.backfilled++;
        summary.backfilledIds.push(row.id);
    }
    return summary;
}

async function main(args) {
    const backfill = args.includes('--backfill');
    const canonicalPath = resolve('data/job_agent.db');
    const dbPath = process.env.JOB_AGENT_DB_PATH
        ? resolve(process.env.JOB_AGENT_DB_PATH)
        : canonicalPath;
    if (backfill && process.env.CAREER_OPS_TEST === '1' && dbPath === canonicalPath) {
        throw new Error('Refusing digest backfill against canonical DB while CAREER_OPS_TEST=1');
    }
    if (!existsSync(dbPath)) throw new Error(`Database not found: ${dbPath}`);

    const db = new DatabaseSync(dbPath, backfill ? {} : { readOnly: true });
    try {
        const summary = reconcileResumeDigests(db, { backfill });
        console.log(JSON.stringify({ mode: backfill ? 'backfill' : 'audit', dbPath, ...summary }, null, 2));
    } finally {
        db.close();
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2)).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
