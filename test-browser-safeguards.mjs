/**
 * test-browser-safeguards.mjs — Isolated Verification of Browser Safeguards,
 * READY_FOR_REVIEW Guards, Field Mappings, and Explicit Answer Reuse
 */

import assert from 'node:assert/strict';
import { existsSync, unlinkSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium } from 'playwright';

const TEST_DB_PATH = resolve(process.cwd(), 'data', 'test_browser_safeguards.db');
const CANONICAL_DB_PATH = resolve(process.cwd(), 'data', 'job_agent.db');

function cleanupTestDb() {
    for (const f of [TEST_DB_PATH, `${TEST_DB_PATH}-wal`, `${TEST_DB_PATH}-shm`]) {
        if (existsSync(f)) {
            try { unlinkSync(f); } catch {}
        }
    }
}

cleanupTestDb();
process.env.CAREER_OPS_TEST = '1';
process.env.JOB_AGENT_DB_PATH = TEST_DB_PATH;

const { getDb, closeDb, getDbPath } = await import('./db/db.mjs');
if (resolve(getDbPath()) === CANONICAL_DB_PATH) {
    throw new Error('SAFETY ABORT: resolved to canonical DB');
}

const { runMigrations } = await import('./db/migrate.js');
runMigrations(getDb(), { quiet: true });

const {
    upsertCompany,
    upsertJobPosting,
    upsertCandidateFact,
    getJob,
    getApplication,
    APPLICATION_STATES
} = await import('./db/repo.mjs');

const { BaseApplyAdapter } = await import('./application/adapters/base.mjs');
const { GenericApplyAdapter } = await import('./application/adapters/generic-apply.mjs');
const { classifyField, FIELD_CLASSIFICATIONS } = await import('./application/detection/classify-fields.mjs');
const { mapFieldsToCandidateData, recordUserAnswer } = await import('./application/autofill/answer-mapper.mjs');
const { fillApplicationFields } = await import('./application/autofill/fill-fields.mjs');
const { seedAnswerBank, CANONICAL_INTENTS } = await import('./application/answers/bank.mjs');
const { runApplicationWorkflow } = await import('./application/apply.mjs');
const { generateLatexResume } = await import('./resume/generate-latex-resume.mjs');

let passed = 0;
let failed = 0;

function pass(name) {
    console.log(`  ✅ PASS: ${name}`);
    passed++;
}

async function test(name, fn) {
    try {
        await fn();
        pass(name);
    } catch (err) {
        console.error(`  ❌ FAIL: ${name}\n     ${err.stack || err.message}`);
        failed++;
    }
}

console.log('====================================================');
console.log('🧪 BROWSER SAFEGUARDS & MAPPING REGRESSION SUITE');
console.log('====================================================\n');

const browser = await chromium.launch({ headless: true });

try {
    await test('Self-identification cannot reuse a generic race answer on a different question', () => {
        const field = { id: 'self_id', label: 'Are you a member of this group?', classification: 'eeo_race', isSensitive: true };
        const candidateAnswers = [{ question_key: 'eeo_race', answer_value: 'Other', confirmed_by_user: 1 }];
        const mapped = mapFieldsToCandidateData([field], { candidateAnswers });
        assert.equal(mapped.mappings[0].mappedValue, null);
        assert.equal(mapped.canAutoProceed, false);
    });

    await test('A resume alone cannot satisfy a required cover letter', async () => {
        const { validateApplication } = await import('./application/validation/validate-application.mjs');
        const checked = await validateApplication(null, {
            resumeAttached: true,
            mappedFields: [{ type: 'file', label: 'Cover letter', classification: 'cover_letter', required: true }]
        });
        assert.equal(checked.valid, false);
        assert.match(checked.errors[0], /Cover letter/);
    });

    await test('Ashby binary answers survive hidden checkboxes without submitting', async () => {
        const { detectFields } = await import('./application/detection/detect-fields.mjs');
        const { installSubmitLock } = await import('./application/browser/submit-lock.mjs');
        const page = await browser.newPage();
        const question = 'Do you have experience with AI coding agents such as GitHub Copilot?';
        await page.setContent(`<form onsubmit="window.sent=true;return false">
            <label>${question}</label><div class="ashby-application-form-input-yesno">
            <button aria-pressed="false" data-option="no">No</button>
            <button aria-pressed="false" data-option="yes" onclick="this.setAttribute('aria-pressed','true')">Yes</button>
            <input type="checkbox" hidden name="choice"></div></form>`);
        await installSubmitLock(page);
        const fields = await detectFields(page);
        assert.equal(fields.length, 1);
        const { mappings } = mapFieldsToCandidateData(fields, { candidateAnswers: [{
            question_key: question, question_text: question, confirmed_by_user: 1, answer_value: 'Yes'
        }] });
        assert.equal((await fillApplicationFields(page, mappings)).successfulCount, 1);
        assert.equal(await page.locator('[aria-pressed=true]').innerText(), 'Yes');
        assert.equal(await page.evaluate(() => Boolean(window.sent)), false);
        await page.close();
    });
    // ── 1. Navigation Submit Guard ────────────────────────────────────────────
    await test('1.1: handleNextStep skips implicit <button>Continue</button> inside <form> without submitting', async () => {
        const page = await browser.newPage();
        await page.setContent(`
            <form id="app-form" onsubmit="window.__submitted = true; return false;">
                <input name="full_name" value="Test User" />
                <button id="cont-btn">Continue</button>
            </form>
        `);
        const adapter = new BaseApplyAdapter('test');
        const res = await adapter.handleNextStep(page);
        const submitted = await page.evaluate(() => Boolean(window.__submitted));
        assert.strictEqual(res.clicked, false);
        assert.strictEqual(res.skippedSubmitControl, true);
        assert.strictEqual(submitted, false);
        await page.close();
    });

    await test('1.2: handleNextStep blocks JS-dispatched submit event on type="button" Continue', async () => {
        const page = await browser.newPage();
        await page.setContent(`
            <form id="app-form" onsubmit="window.__submitted = true; return false;">
                <button type="button" id="cont-btn" onclick="document.getElementById('app-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))">Continue</button>
            </form>
        `);
        const adapter = new BaseApplyAdapter('test');
        const res = await adapter.handleNextStep(page);
        const submitted = await page.evaluate(() => Boolean(window.__submitted));
        assert.strictEqual(res.clicked, false);
        assert.strictEqual(res.blockedSubmit, true);
        assert.strictEqual(submitted, false);
        await page.close();
    });

    await test('1.3: handleNextStep clicks genuine non-submit type="button" Continue', async () => {
        const page = await browser.newPage();
        await page.setContent(`
            <form id="app-form" onsubmit="window.__submitted = true; return false;">
                <button type="button" id="cont-btn" onclick="window.__stepAdvanced = true;">Continue</button>
            </form>
        `);
        const adapter = new BaseApplyAdapter('test');
        const res = await adapter.handleNextStep(page);
        const state = await page.evaluate(() => ({
            submitted: Boolean(window.__submitted),
            advanced: Boolean(window.__stepAdvanced)
        }));
        assert.strictEqual(res.clicked, true);
        assert.strictEqual(state.advanced, true);
        assert.strictEqual(state.submitted, false);
        await page.close();
    });

    await test('1.4: handleNextStep blocks async setTimeout form.submit() on Continue button', async () => {
        const page = await browser.newPage();
        await page.setContent(`
            <form id="app-form" onsubmit="window.__submitted = true; return false;">
                <button type="button" id="cont-btn" onclick="setTimeout(() => document.getElementById('app-form').submit(), 0)">Continue</button>
            </form>
        `);
        const adapter = new BaseApplyAdapter('test');
        const res = await adapter.handleNextStep(page);
        const submitted = await page.evaluate(() => Boolean(window.__submitted));
        assert.strictEqual(res.clicked, false);
        assert.strictEqual(res.blockedSubmit, true);
        assert.strictEqual(submitted, false);
        await page.close();
    });

    await test('1.5: GenericApplyAdapter pauses at ambiguous navigation controls without clicking', async () => {
        const page = await browser.newPage();
        await page.setContent(`<form><button type="button">Continue</button></form>`);
        const generic = new GenericApplyAdapter();
        const res = await generic.handleNextStep(page);
        assert.strictEqual(res.clicked, false);
        assert.strictEqual(res.pausedForSafety, true);
        await page.close();
    });

    await test('1.6: Delayed native submit and requestSubmit stay blocked after Continue returns', async () => {
        const page = await browser.newPage();
        let requests = 0;
        try {
            await page.route('https://offline.test/submit', async route => {
                requests++;
                await route.abort();
            });
            await page.setContent(`
                <form action="https://offline.test/submit" method="post" onsubmit="window.submitEvents++">
                    <button type="button" onclick="setTimeout(() => {
                        window.timerFinished = true;
                        this.form.submit();
                        this.form.requestSubmit();
                    }, 350)">Continue</button>
                </form>
                <script>window.submitEvents = 0;</script>
            `);
            const result = await new BaseApplyAdapter('test').handleNextStep(page);
            assert.equal(result.clicked, true);
            await page.waitForFunction(() => window.timerFinished);
            assert.equal(await page.evaluate(() => window.submitEvents), 0);
            assert.equal(await page.evaluate(() => window[Symbol.for('career-ops.submit-lock')].blocked), 2);
            assert.equal(requests, 0);
        } finally {
            await page.close();
        }
    });

    // ── 2. Field Classification & Semantic Mappings ───────────────────────────
    await test('2.1: Tool-specific React experience is NOT classified as TOTAL_EXPERIENCE and does not receive total exp', () => {
        const reactField = {
            name: 'react_years',
            label: 'Years of experience with React',
            type: 'number',
            required: true,
            ...classifyField({ name: 'react_years', label: 'Years of experience with React', type: 'number' })
        };
        assert.notStrictEqual(reactField.classification, FIELD_CLASSIFICATIONS.TOTAL_EXPERIENCE);
        const mapped = mapFieldsToCandidateData([reactField], {
            candidateFacts: [
                { id: 'f1', category: 'experience', identifier: 'total_experience_months', value: '14', verified: 1 }
            ]
        });
        assert.strictEqual(mapped.canAutoProceed, false);
        assert.strictEqual(mapped.mappings[0].status, 'needs_user_input');
        assert.strictEqual(mapped.mappings[0].mappedValue, null);
    });

    await test('2.2: Total experience uses verified facts (not hardcoded 7 months) and formats numeric vs text', () => {
        const textField = {
            name: 'total_exp',
            label: 'Total work experience',
            type: 'text',
            required: true,
            ...classifyField({ name: 'total_exp', label: 'Total work experience', type: 'text' })
        };
        const mapped = mapFieldsToCandidateData([textField], {
            candidateFacts: [
                { id: 'f1', category: 'experience', identifier: 'total_experience_months', value: '14', verified: 1 },
                { id: 'f2', category: 'experience', identifier: 'total_experience_years', value: '1.17', verified: 1 }
            ]
        });
        assert.strictEqual(mapped.mappings[0].status, 'mapped');
        assert.strictEqual(mapped.mappings[0].mappedValue, '1.17 years');
    });

    await test('2.3: Date fields (earliest start date / last working day) reject text notice period', () => {
        const startDateField = {
            name: 'start_date',
            label: 'Earliest start date',
            type: 'date',
            required: true,
            ...classifyField({ name: 'start_date', label: 'Earliest start date', type: 'date' })
        };
        const lwdField = {
            name: 'lwd',
            label: 'What was your last working day?',
            type: 'text',
            required: true,
            ...classifyField({ name: 'lwd', label: 'What was your last working day?', type: 'text' })
        };
        const mapped = mapFieldsToCandidateData([startDateField, lwdField], {
            candidateFacts: [
                { id: 'f_np', category: 'compensation', identifier: 'notice_period_days', value: '0', verified: 1 }
            ]
        });
        assert.strictEqual(mapped.canAutoProceed, false);
        assert.strictEqual(mapped.mappings[0].status, 'needs_user_input');
        assert.strictEqual(mapped.mappings[1].status, 'needs_user_input');
    });

    await test('2.4: Current CTC never resolves to Expected CTC; Expected CTC maps cleanly when verified', () => {
        const currentCtcField = {
            name: 'curr_ctc',
            label: 'What is your current CTC / last drawn CTC?',
            type: 'text',
            required: true,
            ...classifyField({ name: 'curr_ctc', label: 'What is your current CTC / last drawn CTC?', type: 'text' })
        };
        const expectedCtcField = {
            name: 'exp_ctc',
            label: 'Expected CTC (LPA)',
            type: 'text',
            required: true,
            ...classifyField({ name: 'exp_ctc', label: 'Expected CTC (LPA)', type: 'text' })
        };
        assert.strictEqual(currentCtcField.classification, FIELD_CLASSIFICATIONS.CURRENT_CTC);
        assert.strictEqual(expectedCtcField.classification, FIELD_CLASSIFICATIONS.EXPECTED_CTC);

        const mapped = mapFieldsToCandidateData([currentCtcField, expectedCtcField], {
            candidateFacts: [
                { id: 'f_exp_ctc', category: 'compensation', identifier: 'expected_ctc_lpa', value: '5.5', verified: 1 }
            ]
        });
        assert.strictEqual(mapped.mappings[0].status, 'needs_user_input');
        assert.strictEqual(mapped.mappings[0].mappedValue, null);
        assert.strictEqual(mapped.mappings[1].status, 'mapped');
        assert.strictEqual(mapped.mappings[1].mappedValue, '5.5 LPA');
    });

    await test('2.5: University, India work auth, India sponsorship, and Hyderabad relocation map from verified facts while US auth pauses', () => {
        const fields = [
            { name: 'univ', label: 'University / College Name', type: 'text', required: true },
            { name: 'wa_in', label: 'Are you legally authorized to work in India?', type: 'radio', required: true },
            { name: 'sp_in', label: 'Will you require visa sponsorship in India?', type: 'radio', required: true },
            { name: 'reloc', label: 'Are you willing to relocate to Hyderabad?', type: 'radio', required: true },
            { name: 'wa_us', label: 'Are you authorized to work in the United States?', type: 'radio', required: true }
        ].map(f => ({ ...f, ...classifyField(f) }));

        const mapped = mapFieldsToCandidateData(fields, {
            candidateFacts: [
                { id: 'f_edu', category: 'education', identifier: 'college_name', value: 'Synthetic Institute of Tech', verified: 1 },
                { id: 'f_c', category: 'identity', identifier: 'contact-country', value: 'India', verified: 1 },
                { id: 'f_wa', category: 'legal', identifier: 'work_authorization_india', value: 'true', verified: 1 },
                { id: 'f_sp', category: 'legal', identifier: 'requires_sponsorship_india', value: 'false', verified: 1 },
                { id: 'f_rel', category: 'preferences', identifier: 'open_to_relocation', value: 'true', verified: 1 }
            ]
        });

        assert.strictEqual(mapped.mappings[0].mappedValue, 'Synthetic Institute of Tech');
        assert.strictEqual(mapped.mappings[1].mappedValue, 'Yes');
        assert.strictEqual(mapped.mappings[2].mappedValue, 'No');
        assert.strictEqual(mapped.mappings[4].status, 'needs_user_input');
    });

    await test('2.6: France work auth and EUR salary never receive India work auth or INR pay; Ashby similar-role exp classifies as TOTAL_EXPERIENCE', () => {
        const ashbySimilar = { name: 'exp_role', label: 'What is your total work experience in a similar role/ capacity?', type: 'text', required: true };
        const franceWa = { name: 'wa_fr', label: 'Are you legally authorized to work in France?', type: 'radio', required: true };
        const eurPay = { name: 'sal_eur', label: 'What is your expected salary in EUR?', type: 'number', required: true };

        const classifiedAshby = classifyField(ashbySimilar);
        assert.strictEqual(classifiedAshby.classification, FIELD_CLASSIFICATIONS.TOTAL_EXPERIENCE);

        const mapped = mapFieldsToCandidateData([
            { ...franceWa, ...classifyField(franceWa) },
            { ...eurPay, ...classifyField(eurPay) }
        ], {
            candidateFacts: [
                { id: 'f_c', category: 'identity', identifier: 'contact-country', value: 'India', verified: 1 },
                { id: 'f_wa', category: 'legal', identifier: 'work_authorization_india', value: 'true', verified: 1 },
                { id: 'f_exp_inr', category: 'compensation', identifier: 'expected_ctc_exact_inr', value: '550000', verified: 1 }
            ]
        });

        assert.strictEqual(mapped.mappings[0].status, 'needs_user_input');
        assert.strictEqual(mapped.mappings[0].mappedValue, null);
        assert.strictEqual(mapped.mappings[1].status, 'needs_user_input');
        assert.strictEqual(mapped.mappings[1].mappedValue, null);

        const visa = { name: 'visasponsorship_usa', label: 'Will you require visa sponsorship to work in the United States?', type: 'text', required: true };
        const scoped = mapFieldsToCandidateData([{ ...visa, ...classifyField(visa) }], {
            applicationId: 'app-foreign',
            candidateAnswers: [{ question_key: 'app:app-foreign:visasponsorship_usa', answer_value: 'Yes', confirmed_by_user: 1 }]
        });
        assert.strictEqual(scoped.mappings[0].mappedValue, 'Yes');
    });

    // ── 3. Explicit Reusable Answers vs Per-App Isolation ─────────────────────
    await test('2.7: Dropdowns use an exact value and leave unavailable or ambiguous answers unset', async () => {
        const page = await browser.newPage();
        try {
            await page.setContent(`
                <select id="arrangement"><option value="">Choose</option><option value="remote">Remote</option></select>
                <select id="ambiguous"><option value="">Choose</option>
                    <option value="hybrid-a">Hybrid</option><option value="hybrid-b">Hybrid</option>
                </select>
            `);
            const mapped = (selector, mappedValue) => ({ selector, tagName: 'select', status: 'mapped', mappedValue });
            const result = await fillApplicationFields(page, [mapped('#arrangement', 'remote'), mapped('#ambiguous', 'Hybrid')]);
            assert.equal(result.successfulCount, 1);
            assert.equal(result.failedCount, 1);
            assert.equal(await page.inputValue('#arrangement'), 'remote');
            assert.equal(await page.inputValue('#ambiguous'), '');
            const unavailable = await fillApplicationFields(page, [mapped('#ambiguous', 'Onsite')]);
            assert.equal(unavailable.failedCount, 1);
            assert.equal(await page.inputValue('#ambiguous'), '');
        } finally {
            await page.close();
        }
    });

    await test('3.1: Explicit reusable answer is shared across apps, while referral source stays per-application', () => {
        const db = getDb();
        // Record a reusable answer on app_1
        recordUserAnswer({
            applicationId: 'app_1',
            questionKey: 'react_years',
            questionText: 'Years of experience with React',
            answerValue: '1',
            isGlobal: true
        });
        // Attempt to record a referral answer with isGlobal: true — must stay app-scoped!
        recordUserAnswer({
            applicationId: 'app_1',
            questionKey: 'referral_source',
            questionText: 'How did you hear about this role?',
            answerValue: 'LinkedIn',
            isGlobal: true
        });

        const allAnswers = db.prepare('SELECT * FROM candidate_answers').all();
        const reactField = { name: 'react_years', label: 'Years of experience with React', type: 'number', required: true, ...classifyField({ name: 'react_years', label: 'Years of experience with React', type: 'number' }) };
        const refField = { name: 'referral_source', label: 'How did you hear about this role?', type: 'text', required: true, ...classifyField({ name: 'referral_source', label: 'How did you hear about this role?', type: 'text' }) };

        const mappedApp2 = mapFieldsToCandidateData([reactField, refField], {
            candidateAnswers: allAnswers,
            applicationId: 'app_2',
            db
        });

        assert.strictEqual(mappedApp2.mappings[0].status, 'mapped');
        assert.strictEqual(mappedApp2.mappings[0].mappedValue, '1');
        assert.strictEqual(mappedApp2.mappings[1].status, 'needs_user_input');
        assert.strictEqual(mappedApp2.mappings[1].mappedValue, null);

        // Equivalent wording with different field key reuses global answer
        const altWordingField = { name: 'custom_q_99', label: 'How many years of React experience do you have?', type: 'number', required: true, ...classifyField({ name: 'custom_q_99', label: 'How many years of React experience do you have?', type: 'number' }) };
        const mappedAlt = mapFieldsToCandidateData([altWordingField], {
            candidateAnswers: allAnswers,
            applicationId: 'app_2',
            db
        });
        assert.strictEqual(mappedAlt.mappings[0].status, 'mapped');
        assert.strictEqual(mappedAlt.mappings[0].mappedValue, '1');

        // Referral without applicationId must throw rather than saving globally
        assert.throws(() => {
            recordUserAnswer({
                questionKey: 'referral_no_app',
                questionText: 'How did you hear about this role?',
                answerValue: 'LinkedIn',
                isGlobal: true
            });
        }, /requires an applicationId/i);
    });

    // ── 4. READY_FOR_REVIEW Guard on Missing Resume Attachment ────────────────
    await test('4.1: Workflow never reaches READY_FOR_REVIEW when resume upload fails to attach', async () => {
        const db = getDb();
        upsertCompany({
            id: 'comp_guard_test',
            name: 'GuardTestCo',
            lifecycle_status: 'APPROVED',
            submission_policy: 'MANUAL_REVIEW',
            policy_status: 'permitted'
        });
        upsertJobPosting({
            id: 'job_guard_test_1',
            company_id: 'comp_guard_test',
            title: 'Software Engineer',
            location: 'Bengaluru, India',
            job_url: 'https://boards.greenhouse.io/guardtest/jobs/1',
            source: 'greenhouse',
            status: 'active',
            description: 'Build backend APIs with Node.js and TypeScript. 0-2 years experience.'
        });
        upsertCandidateFact({ id: 'gf_name', category: 'identity', identifier: 'full_name', value: 'Test Candidate', verified: 1 });
        upsertCandidateFact({ id: 'gf_email', category: 'identity', identifier: 'email', value: 'test.cand@realtest.org', verified: 1 });
        upsertCandidateFact({ id: 'gf_phone', category: 'identity', identifier: 'phone', value: '+91-9000000001', verified: 1 });

        const resGen = await generateLatexResume({
            job: getJob('job_guard_test_1'),
            outputDir: resolve(process.cwd(), 'output/test_safeguards')
        });
        assert.ok(resGen.resumeVersionId, resGen.compileError);

        // Simulate a form where the file input rejects/clears the upload on change
        const htmlNoUpload = `
            <form id="gh-form">
                <label for="name">Full Name</label><input id="name" name="name" required />
                <label for="email">Email</label><input id="email" name="email" type="email" required />
                <label for="resume">Resume</label><input id="resume" name="resume" type="file" onchange="this.value=''" />
            </form>
        `;

        const result = await runApplicationWorkflow('job_guard_test_1', {
            dryRun: true,
            allowConsider: true,
            userOverrideReason: 'Test guard',
            htmlContent: htmlNoUpload,
            reviewPacketsDir: resolve(process.cwd(), 'output/test_safeguards')
        });

        assert.strictEqual(result.status, APPLICATION_STATES.NEEDS_USER_INPUT);
        assert.strictEqual(result.canProceedToSubmit, false);
        const appRow = getApplication(result.applicationId);
        assert.strictEqual(appRow.state, APPLICATION_STATES.NEEDS_USER_INPUT);
    });

    await test('4.2: Workflow never reaches READY_FOR_REVIEW when form has NO upload control but resume is expected', async () => {
        const htmlNoFileInput = `
            <form id="gh-form">
                <label for="name">Full Name</label><input id="name" name="name" required />
                <label for="email">Email</label><input id="email" name="email" type="email" required />
            </form>
        `;
        const result = await runApplicationWorkflow('job_guard_test_1', {
            dryRun: true,
            allowConsider: true,
            userOverrideReason: 'Test no file input guard',
            htmlContent: htmlNoFileInput,
            reviewPacketsDir: resolve(process.cwd(), 'output/test_safeguards')
        });
        assert.strictEqual(result.status, APPLICATION_STATES.NEEDS_USER_INPUT);
        assert.strictEqual(result.canProceedToSubmit, false);
    });

    console.log('\n====================================================');
    console.log(`📊 Safeguards Suite Results: ${passed} PASSED, ${failed} FAILED`);
    console.log('====================================================');
    if (failed > 0) process.exitCode = 1;
} finally {
    await browser.close();
    closeDb();
    cleanupTestDb();
    try { rmSync(resolve(process.cwd(), 'output/test_safeguards'), { recursive: true, force: true }); } catch {}
}
