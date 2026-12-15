/**
 * test-resume-attachment-preview.mjs — Focused regression test for resume upload verification
 *
 * Verifies that attachResume succeeds when:
 *   1. File input retains .files in DOM (standard Lever/Ashby pattern)
 *   2. Modern Greenhouse replaces the file input with .file-upload__filename preview component
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { chromium } from 'playwright';

// Environment isolation
process.env.CAREER_OPS_TEST = '1';
process.env.JOB_AGENT_DB_PATH = 'data/test_attachment_preview.db';

const CANONICAL_DB_PATH = path.resolve('data/job_agent.db');
const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(CANONICAL_DB_PATH)).digest('hex').toUpperCase();

const { attachResume } = await import('./application/documents/attach-resume.mjs');
const { AshbyApplyAdapter } = await import('./application/adapters/ashby-apply.mjs');
const { generateLatexResume, calculatePdfHash } = await import('./resume/generate-latex-resume.mjs');

console.log('\n=== Testing Resume Attachment Verification Logic ===\n');

const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();

const { pdfPath: testPdf, compiled, compileError } = await generateLatexResume({
    dryRun: true, outputDir: path.resolve('output/test-attachment-preview'), filename: 'attachment-probe'
});
assert(compiled, compileError);
const testPdfName = path.basename(testPdf);
const resumeVersion = { file_path: testPdf, sha256: calculatePdfHash(testPdf) };

// Test Case 1: Standard file input retaining .files (Lever / Ashby)
await page.setContent(`
  <form id="lever-form">
    <label for="resume-input">Resume/CV</label>
    <input type="file" id="resume-input" name="resume" accept=".pdf">
  </form>
`);

await assert.rejects(() => attachResume(page, { pdfPath: testPdf }), /Resume integrity violation/);
await assert.rejects(() => attachResume(page, { resumeVersion: { file_path: testPdf } }), /registered SHA-256 digest/);
assert.equal(await page.locator('#resume-input').evaluate(input => input.files.length), 0);
console.log('  PASS: A missing version or registered digest is rejected before upload');
const res1 = await attachResume(page, { resumeVersion });
assert.strictEqual(res1.success, true, 'Case 1: Must succeed on standard file input');
assert.strictEqual(res1.fileName, testPdfName);
console.log('  ✓ PASS: Case 1 — Standard file input retaining .files (Lever/Ashby pattern)');

// Test Case 2: Greenhouse pattern — file input replaced by .file-upload__filename preview
await page.setContent(`
  <form id="gh-form">
    <div class="file-upload">
      <div id="upload-label-resume">Resume/CV</div>
      <input type="file" id="resume" class="visually-hidden">
    </div>
  </form>
`);

// Mock Greenhouse replacement behavior on file selection
await page.evaluate(filename => {
    const inp = document.querySelector('#resume');
    inp.addEventListener('change', () => {
        const parent = inp.closest('.file-upload');
        inp.remove(); // Greenhouse removes or hides input
        const preview = document.createElement('div');
        preview.className = 'file-upload__filename';
        preview.textContent = filename;
        parent.appendChild(preview);
    });
}, testPdfName);

const res2 = await attachResume(page, { resumeVersion });
assert.strictEqual(res2.success, true, 'Case 2: Must succeed when file input is replaced by preview element');
assert.strictEqual(res2.verifiedUpload.isUploadedPreview, true, 'Must identify uploaded preview element');
console.log('  ✓ PASS: Case 2 — Greenhouse pattern with .file-upload__filename preview component');

// Test Case 3: Ashby can display the filename before the server accepts it.
const ashbyUrl = 'https://jobs.ashbyhq.com/example/application';
const ashbyMutation = 'https://jobs.ashbyhq.com/api/test-upload';
await page.route(ashbyUrl, route => route.fulfill({
    contentType: 'text/html',
    body: `
        <input type="file" id="resume" name="resume">
        <script>
            document.querySelector('#resume').addEventListener('change', () => {
                fetch('/api/test-upload', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ operationName: 'ApiSetFormValueToFile' })
                });
            });
        </script>
    `
}));
let waitForUpload;
await page.route(ashbyMutation, route => waitForUpload(route));
const ashby = new AshbyApplyAdapter();

async function checkAshbyAcknowledgement(payload, expectSuccess) {
    await page.goto(ashbyUrl);
    let settled = false;
    const request = new Promise(resolve => { waitForUpload = resolve; });
    const attaching = ashby.attachResume(page, { resumeVersion }).then(result => {
        settled = true;
        return result;
    });
    const route = await request;
    assert.equal(await page.locator('#resume').evaluate(input => input.files.length), 1);
    assert.equal(settled, false, 'Local file selection must not complete the upload check');
    await route.fulfill({ json: payload });
    assert.equal((await attaching).success, expectSuccess);
}

await checkAshbyAcknowledgement({ data: { setFormValueToFile: true } }, true);
await checkAshbyAcknowledgement({ errors: [{ message: 'Test upload failure' }] }, false);
console.log('  PASS: Ashby waits for server acknowledgement and rejects an upload error');

await browser.close();

// Verify canonical DB untouched
const hashAfter = crypto.createHash('sha256').update(fs.readFileSync(CANONICAL_DB_PATH)).digest('hex').toUpperCase();
assert.strictEqual(hashAfter, hashBefore, 'Canonical DB hash must remain unchanged');
console.log('  ✓ PASS: Canonical DB verified 100% untouched\n');
