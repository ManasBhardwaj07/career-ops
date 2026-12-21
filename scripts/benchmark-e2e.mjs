#!/usr/bin/env node
/**
 * Isolated two-job staging benchmark. It copies only verified candidate facts
 * and confirmed reusable answers into a disposable DB, uses local mock forms,
 * and removes only the unique temporary directory it creates.
 */

import { DatabaseSync } from 'node:sqlite';
import {
    existsSync, mkdirSync, mkdtempSync, readdirSync,
    rmSync, writeFileSync
} from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';

const workspace = process.cwd();
const sourceDbPath = resolve(workspace, 'data/job_agent.db');
const tempRoot = mkdtempSync(join(tmpdir(), 'career-ops-benchmark-'));
const isolatedDbPath = join(tempRoot, 'job_agent.db');
const artifactRoot = join(tempRoot, 'artifacts');
const profileDir = join(tempRoot, 'browser-profile');
process.env.CAREER_OPS_TEST = '1';
process.env.JOB_AGENT_DB_PATH = isolatedDbPath;

function copyRows(source, target, table, whereClause, params = []) {
    const sourceColumns = source.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    const targetColumns = target.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name);
    const columns = sourceColumns.filter(column => targetColumns.includes(column));
    if (!columns.length) return 0;
    const rows = source.prepare(`SELECT ${columns.join(', ')} FROM ${table} WHERE ${whereClause}`).all(...params);
    const values = columns.map(() => '?').join(', ');
    const insert = target.prepare(`INSERT OR IGNORE INTO ${table} (${columns.join(', ')}) VALUES (${values})`);
    for (const row of rows) insert.run(...columns.map(column => row[column]));
    return rows.length;
}

function listFiles(directory) {
    if (!existsSync(directory)) return [];
    return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
        const fullPath = join(directory, entry.name);
        return entry.isDirectory() ? listFiles(fullPath) : [fullPath];
    });
}

function timestampForFilename(date = new Date()) {
    return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, '').replace('T', '_').replace('Z', '');
}

function writeReports(report) {
    const runsDir = resolve(workspace, 'data/runs');
    mkdirSync(runsDir, { recursive: true });
    const base = `benchmark_${timestampForFilename()}`;
    let historyPath = join(runsDir, `${base}.json`);
    let suffix = 1;
    while (existsSync(historyPath)) historyPath = join(runsDir, `${base}_${suffix++}.json`);
    const latestPath = join(runsDir, 'benchmark-latest.json');
    const json = JSON.stringify(report, null, 2) + '\n';
    writeFileSync(historyPath, json, 'utf8');
    writeFileSync(latestPath, json, 'utf8');
    return { historyPath: historyPath.replace(`${workspace}${process.platform === 'win32' ? '\\' : '/'}`, ''), latestPath: latestPath.replace(`${workspace}${process.platform === 'win32' ? '\\' : '/'}`, '') };
}

const mockHtml = job => `
<!doctype html><html><head><title>Application for ${job.title} at ${job.companyName}</title></head>
<body><h1>${job.companyName}</h1><form id="application_form" action="/apply" method="post">
  <label for="first_name">First Name</label><input id="first_name" name="first_name" autocomplete="given-name" required>
  <label for="last_name">Last Name</label><input id="last_name" name="last_name" autocomplete="family-name" required>
  <label for="email">Email</label><input id="email" name="email" type="email" required>
  <label for="phone">Phone</label><input id="phone" name="phone" type="tel" required>
  <label for="resume">Resume/CV</label><input id="resume" name="resume" type="file" accept=".pdf" required>
  <button type="submit" id="submit_app">Submit Application</button>
</form><script>window.__submitEvents = 0; document.querySelector('#application_form').addEventListener('submit', () => window.__submitEvents++);</script></body></html>`;

let isolatedDb = null;
let browserSession = null;
let sourceDb = null;

try {
    const { getDb, closeDb } = await import('../db/db.mjs');
    const { runMigrations } = await import('../db/migrate.js');
    const repo = await import('../db/repo.mjs');
    const { evaluateJobOffer } = await import('../matching/pipeline.mjs');
    const { normalizeCrawledJob } = await import('../discovery/crawler/normalize-job.mjs');
    const { seedAnswerBank } = await import('../application/answers/bank.mjs');
    const { generateLatexResume } = await import('../resume/generate-latex-resume.mjs');
    const { runApplicationWorkflow } = await import('../application/apply.mjs');
    const { createReusableBrowserSession } = await import('../application/browser/session.mjs');
    const { exportApplicationsMarkdown } = await import('../tracking/export-tracker.mjs');

    sourceDb = new DatabaseSync(sourceDbPath, { readOnly: true });
    isolatedDb = getDb();
    runMigrations(isolatedDb, { quiet: true });
    mkdirSync(artifactRoot, { recursive: true });

    const copied = {
        verifiedFacts: copyRows(sourceDb, isolatedDb, 'candidate_facts', 'verified = 1'),
        verifiedEvidence: copyRows(sourceDb, isolatedDb, 'evidence_records', 'verified = 1 AND fact_id IN (SELECT id FROM candidate_facts WHERE verified = 1)'),
        confirmedAnswers: copyRows(sourceDb, isolatedDb, 'candidate_answers', 'confirmed_by_user = 1'),
        confirmedProfileFields: copyRows(sourceDb, isolatedDb, 'autofill_profile_fields', 'confirmed_by_user = 1'),
        confirmedAnswerBankRows: copyRows(sourceDb, isolatedDb, 'answer_bank', 'confirmed_by_user = 1')
    };
    if (isolatedDb.prepare('SELECT COUNT(*) AS n FROM answer_bank').get().n === 0) seedAnswerBank(isolatedDb);
    const candidateFacts = repo.getCandidateFacts().filter(fact => Number(fact.verified) === 1);

    const jobs = [
        {
            id: 'job_benchmark_backend',
            companyId: 'company_benchmark_backend',
            companyName: 'CareerOps Benchmark Backend',
            title: 'Junior Backend Software Engineer',
            ats: 'greenhouse',
            url: 'https://boards.greenhouse.io/careeropsbenchmark/jobs/1001',
            description: 'Early-career backend software engineer role in Bengaluru, India. Full-time, on-site. Compensation ₹5-6 LPA. Minimum experience 0 years. Work includes Node.js, TypeScript, REST APIs, PostgreSQL, Redis, Docker, and distributed job processing.'
        },
        {
            id: 'job_benchmark_fullstack',
            companyId: 'company_benchmark_fullstack',
            companyName: 'CareerOps Benchmark Full Stack',
            title: 'Junior Full Stack Software Engineer',
            ats: 'ashby',
            url: 'https://jobs.ashbyhq.com/careeropsbenchmark/00000000-0000-4000-8000-000000000002',
            description: 'Early-career full stack software engineer role in Bengaluru, India. Full-time, on-site. Compensation ₹5-6 LPA. Minimum experience 0 years. Work includes React, TypeScript, Node.js, REST APIs, PostgreSQL, Docker, and AWS.'
        }
    ];

    const tDiscovery = performance.now();
    const normalizedJobs = jobs.map(job => normalizeCrawledJob({
        company_id: job.companyId,
        title: job.title,
        description: job.description,
        url: job.url,
        location: 'Bengaluru, India',
        remote_type: 'onsite',
        employment_type: 'full-time',
        raw_payload: { benchmark_fixture: true }
    }));
    const discoveryNormalizationMs = +(performance.now() - tDiscovery).toFixed(2);

    const matching = [];
    let matchingMs = 0;
    for (const job of jobs) {
        const tMatch = performance.now();
        const matchInput = {
            ...job,
            description: job.description,
            description_text: job.description,
            location: 'Bengaluru, India',
            remote_type: 'onsite',
            employment_type: 'full-time'
        };
        const result = evaluateJobOffer(matchInput, candidateFacts);
        matchingMs += performance.now() - tMatch;
        matching.push({
            jobId: job.id,
            title: job.title,
            recommendation: result.recommendation,
            tier1Passed: result.tier1.passed,
            tier2Eligibility: result.tier2.eligibility,
            tier2Gates: result.tier2.gates.map(gate => ({ gate: gate.gate, outcome: gate.outcome })),
            tier3MatchScore: result.tier3?.matchScore ?? null
        });
        if (!result.tier1.passed || result.tier2.eligibility !== 'PASS' || result.recommendation === 'DO_NOT_APPLY') {
            throw new Error(`Benchmark fixture did not pass matching gates for ${job.id}: ${result.recommendation}/${result.tier2.eligibility}; ${JSON.stringify(result.tier2.gates.map(gate => ({ gate: gate.gate, outcome: gate.outcome })))}`);
        }
    }
    matchingMs = +matchingMs.toFixed(2);

    for (const job of jobs) {
        repo.upsertCompany({
            id: job.companyId,
            name: job.companyName,
            domain: `${job.id.replace(/[^a-z0-9]+/gi, '-')}.example`,
            ats_type: job.ats,
            lifecycle_status: 'APPROVED',
            policy_status: 'permitted',
            submission_policy: 'MANUAL_REVIEW'
        });
        const normalized = normalizedJobs.find(item => item.id === job.url);
        repo.upsertJobPosting({
            ...normalized,
            id: job.id,
            company_id: job.companyId,
            title: job.title,
            location: 'Bengaluru, India',
            remote_type: 'onsite',
            employment_type: 'full-time',
            job_url: job.url,
            description: job.description,
            source: job.ats,
            status: 'active'
        });
    }

    const tCold = performance.now();
    const coldResume = await generateLatexResume({ job: { ...jobs[0], company_id: jobs[0].companyId }, outputDir: artifactRoot, forceCompile: true });
    const latexColdMs = +(performance.now() - tCold).toFixed(2);
    if (!coldResume.compiled || !coldResume.validationResult?.valid || coldResume.validationResult.pageCount !== 1) {
        throw new Error(`Cold benchmark PDF failed validation: ${coldResume.compileError || coldResume.validationResult?.errors?.join('; ') || 'not one page'}`);
    }

    const tWarm = performance.now();
    const warmResume = await generateLatexResume({ job: { ...jobs[0], company_id: jobs[0].companyId }, outputDir: artifactRoot, forceCompile: false });
    const latexWarmMs = +(performance.now() - tWarm).toFixed(2);

    browserSession = createReusableBrowserSession({
        headless: true,
        profileDir,
        enableEgressProxy: false,
        reuseOpenPage: true
    });
    const stages = [];
    for (const job of jobs) {
        const started = performance.now();
        const result = await runApplicationWorkflow(job.id, {
            browserSession,
            headless: true,
            dryRun: true,
            autoSubmit: false,
            allowConsider: true,
            reuseOpenPage: true,
            htmlContent: mockHtml(job),
            outputDir: artifactRoot,
            resumeOutputDir: artifactRoot,
            reviewPacketsDir: join(artifactRoot, 'review-packets'),
            screenshotsDir: join(artifactRoot, 'screenshots'),
            coverLettersDir: join(artifactRoot, 'cover-letters'),
            logger: () => {}
        });
        const app = repo.getApplication(result.applicationId);
        const page = await browserSession.getPage();
        const submitEvents = await page.evaluate(() => window.__submitEvents || 0);
        const resumeVersion = app?.resume_version_id ? repo.getResumeVersion(app.resume_version_id) : null;
        let tailoringFacts = {};
        try { tailoringFacts = JSON.parse(resumeVersion?.tailoring_facts_json || '{}'); } catch {}
        stages.push({
            jobId: job.id,
            applicationId: result.applicationId,
            state: result.status,
            elapsedMs: +(performance.now() - started).toFixed(2),
            reviewPacketGenerated: Boolean(result.reviewPacketPath && existsSync(result.reviewPacketPath)),
            screenshotGenerated: Boolean(result.screenshotPath && existsSync(result.screenshotPath)),
            submitEvents,
            resumeVersionId: app?.resume_version_id || null,
            pdfSha256: tailoringFacts.pdf_sha256 || null,
            pdfReusedFromColdBuild: Boolean(resumeVersion?.file_path === coldResume.pdfPath)
        });
    }

    const page = await browserSession.getPage();
    const submitEvents = stages.reduce((sum, stage) => sum + stage.submitEvents, 0);
    const tTracker = performance.now();
    const tracker = exportApplicationsMarkdown({ writeDisk: false, filter: { includeTestApps: true } });
    const trackerExportMs = +(performance.now() - tTracker).toFixed(2);
    const artifactFiles = listFiles(artifactRoot);
    const report = {
        timestamp: new Date().toISOString(),
        isolated: true,
        canonicalDatabaseOpenedReadOnly: true,
        copiedVerifiedDataCounts: copied,
        targetUnder30sMs: 30000,
        timingsMs: {
            discoveryNormalization: discoveryNormalizationMs,
            matchingTwoJobs: matchingMs,
            latexColdCompile: latexColdMs,
            latexWarmResolve: latexWarmMs,
            twoJobBrowserStaging: stages.reduce((sum, stage) => sum + stage.elapsedMs, 0),
            trackerExport: trackerExportMs,
            totalIncludingNormalizationAndMatching: +(discoveryNormalizationMs + matchingMs + stages.reduce((sum, stage) => sum + stage.elapsedMs, 0)).toFixed(2)
        },
        outcomes: {
            matching,
            coldPdfValidatedOnePage: true,
            warmCacheHit: Boolean(warmResume.reusedExisting),
            batch: stages,
            readyForReviewCount: stages.filter(stage => stage.state === 'READY_FOR_REVIEW').length,
            trackerRows: tracker.count,
            submitEvents,
            submissionClicksPermitted: false,
            artifactFilesCreated: artifactFiles.length,
            artifactTypes: Object.fromEntries(['.pdf', '.tex', '.png', '.md'].map(extension => [extension, artifactFiles.filter(path => path.toLowerCase().endsWith(extension)).length]))
        },
        livePortalProbe: { status: 'SKIPPED', reason: 'This benchmark uses local mock forms and performs no live portal navigation.' }
    };
    const paths = writeReports(report);
    report.reportPaths = paths;
    writeFileSync(paths.historyPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    writeFileSync(paths.latestPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(report, null, 2));
    if (report.outcomes.readyForReviewCount !== 2 || report.outcomes.submitEvents !== 0 || !report.outcomes.warmCacheHit) process.exitCode = 1;
} finally {
    if (browserSession) await browserSession.close().catch(() => {});
    sourceDb?.close();
    const dbModule = await import('../db/db.mjs');
    dbModule.closeDb();
    rmSync(tempRoot, { recursive: true, force: true });
}
