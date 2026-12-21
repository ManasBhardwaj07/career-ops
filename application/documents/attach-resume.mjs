/**
 * application/documents/attach-resume.mjs — Verified Resume Attachment
 *
 * Implements Milestone 3D Part 9:
 *   - Verifies the selected PDF from resume_versions before attachment
 *   - Locates appropriate file upload inputs in the portal DOM
 *   - Uploads verified PDF using Playwright file input handling
 *   - Verifies upload success and prevents attaching incorrect / unvalidated documents
 */

import { readFileSync, existsSync } from 'fs';
import { basename } from 'path';
import { validatePdf } from '../../resume/validate-pdf.mjs';
import { verifyResumeIntegrity } from '../../resume/generate-latex-resume.mjs';

// Native file dialogs share browser/OS focus across pages in this process.
let uploadQueue = Promise.resolve();
export async function withUploadLock(operation) {
    const previous = uploadQueue;
    let release;
    uploadQueue = new Promise(resolve => { release = resolve; });
    await previous;
    try { return await operation(); }
    finally { release(); }
}

/**
 * Attaches the verified resume PDF to the application form.
 */
export async function attachResume(page, {
    resumeVersion = null,
    pdfPath = null,
    selector = null,
    logger = null
} = {}) {
    if (!page) throw new Error('Page instance required for attachResume');

    if (!resumeVersion) throw new Error('Resume integrity violation: resume version is required');
    const filePath = pdfPath || resumeVersion.file_path;
    if (!filePath) {
        throw new Error('attachResume: No PDF path or resume_version provided');
    }

    const bytes = readFileSync(filePath);
    if (bytes.length === 0) {
        throw new Error(`Resume PDF file is empty: ${filePath}`);
    }
    verifyResumeIntegrity(resumeVersion, bytes);

    // Validate PDF before attaching (re-verify single-page and text extractability)
    const pdfValidation = await validatePdf(bytes);
    if (!pdfValidation.valid) {
        throw new Error(`Resume PDF failed validation: ${pdfValidation.errors.join('; ')}`);
    }

    // Locate file input element on page if selector not explicitly provided
    let targetSelector = selector;
    if (!targetSelector) {
        targetSelector = await page.evaluate(() => {
            const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
            if (fileInputs.length === 0) return null;

            // Priority 1: Named or labeled specifically for resume/cv
            const resumeInput = fileInputs.find(inp => {
                const text = [
                    inp.name,
                    inp.id,
                    inp.getAttribute('aria-label') || '',
                    inp.closest('label')?.innerText || '',
                    inp.closest('.field')?.innerText || ''
                ].join(' ').toLowerCase();

                return (text.includes('resume') || text.includes('cv')) && !text.includes('cover');
            });

            if (resumeInput) {
                return resumeInput.id ? `#${CSS.escape(resumeInput.id)}` :
                       (resumeInput.name ? `input[name="${CSS.escape(resumeInput.name)}"]` : 'input[type="file"]');
            }

            // Priority 2: First file input
            const first = fileInputs[0];
            return first.id ? `#${CSS.escape(first.id)}` :
                   (first.name ? `input[name="${CSS.escape(first.name)}"]` : 'input[type="file"]');
        });
    }

    if (!targetSelector) {
        return {
            success: false,
            error: 'No file input found on application page for resume upload',
            pdfPath: filePath
        };
    }

    let fileName = basename(filePath);
    try {
        const saved = resumeVersion.tailoring_facts_json;
        const facts = typeof saved === 'string' ? JSON.parse(saved) : saved;
        if (/^[a-z0-9][a-z0-9_.-]*\.pdf$/i.test(facts?.attachment_filename)) fileName = facts.attachment_filename;
    } catch {}
    let uploadedViaChooser = false;
    try {
        const attachBtnSelector = await page.evaluate((sel) => {
            const inp = document.querySelector(sel);
            if (!inp) return null;
            let cur = inp.parentElement;
            for (let depth = 0; cur && cur !== document.body && depth < 6; depth++, cur = cur.parentElement) {
                if (cur.querySelectorAll('input[type="file"]').length > 1) break;
                const buttons = Array.from(cur.querySelectorAll('button, [role="button"]'));
                const attachBtn = buttons.find(b => {
                    const txt = (b.innerText || '').toLowerCase().trim();
                    return txt === 'attach' || txt === 'upload' || txt.includes('attach resume');
                });
                if (attachBtn) {
                    if (attachBtn.id) return `#${CSS.escape(attachBtn.id)}`;
                    attachBtn.setAttribute('data-career-ops-attach-btn', '1');
                    return '[data-career-ops-attach-btn="1"]';
                }
            }
            return null;
        }, targetSelector);

        if (attachBtnSelector) {
            for (let attempt = 0; attempt < 2 && !uploadedViaChooser; attempt++) {
                try {
                    await page.evaluate((sel) => {
                        const el = document.querySelector(sel);
                        if (el) el.scrollIntoView({ block: 'center', behavior: 'instant' });
                    }, attachBtnSelector);
                    await page.waitForTimeout(200);
                    await withUploadLock(async () => {
                        const [fileChooser] = await Promise.all([
                            page.waitForEvent('filechooser', { timeout: 5000 }),
                            page.click(attachBtnSelector)
                        ]);
                        await fileChooser.setFiles({ name: fileName, mimeType: 'application/pdf', buffer: bytes });
                        uploadedViaChooser = true;
                    });
                } catch (attemptErr) {
                    if (attempt === 1) throw attemptErr;
                    await page.waitForTimeout(400);
                }
            }
        }
    } catch (err) {
        if (logger) logger(`[Attach Notice] filechooser fallback (${err.message})`);
    }

    if (!uploadedViaChooser) {
        await page.setInputFiles(targetSelector, {
            name: fileName,
            mimeType: 'application/pdf',
            buffer: bytes
        });
    }

    // Verify upload reflection in DOM (polling up to 12000ms to allow async S3 uploads to complete)
    let verifiedUpload = null;
    let uploadUiError = null;
    const deadline = Date.now() + 12000;

    while (Date.now() < deadline) {
        const check = await page.evaluate(({ sel, expectedName, waitForPreview }) => {
            const inp = document.querySelector(sel);
            const container = inp?.closest('fieldset, .field, [class*="field"], [class*="upload"], [class*="file"]') || inp?.parentElement?.parentElement || inp?.parentElement;
            const containerText = (container?.innerText || '').toLowerCase();
            if (containerText.includes('cannot read properties') || containerText.includes('upload failed')) {
                return { error: container.innerText.trim() };
            }
            // Modern Greenhouse/ATS pattern: file input is replaced by file-upload preview element
            const previewEl = (container || document).querySelector('.file-upload__filename, [class*="filename"], [class*="file-name"], .upload-preview');
            if (previewEl && (previewEl.innerText.includes(expectedName) || previewEl.innerText.trim().length > 0)) {
                return {
                    upload: {
                        fileName: previewEl.innerText.trim(),
                        isUploadedPreview: true
                    }
                };
            }
            if (containerText.includes(expectedName.toLowerCase())) {
                return {
                    upload: {
                        fileName: expectedName,
                        isUploadedPreview: true
                    }
                };
            }
            if (!waitForPreview && inp && inp.files && inp.files.length > 0) {
                return {
                    upload: {
                        fileName: inp.files[0].name,
                        fileSize: inp.files[0].size
                    }
                };
            }
            return {};
        }, { sel: targetSelector, expectedName: fileName, waitForPreview: uploadedViaChooser });

        if (check?.error) {
            uploadUiError = check.error;
            verifiedUpload = null;
            break;
        }
        if (check?.upload) {
            verifiedUpload = check.upload;
            break;
        }
        await page.waitForTimeout(500);
    }

    if (logger && verifiedUpload) logger(`[Resume Attached] ${basename(filePath)} -> ${targetSelector}`);

    return {
        success: Boolean(verifiedUpload),
        pdfPath: filePath,
        fileName: basename(filePath),
        targetSelector,
        pageCount: pdfValidation.pageCount,
        atsParseScore: pdfValidation.atsParseScore,
        verifiedUpload,
        error: uploadUiError || (verifiedUpload ? null : 'File input or upload preview element not verified after upload')
    };
}

/**
 * Attaches a generated cover letter PDF to a cover-letter file input on the page.
 */
export async function attachCoverLetter(page, { pdfPath, selector = null, logger = null } = {}) {
    if (!pdfPath || !existsSync(pdfPath)) {
        return { success: false, error: `Cover letter PDF not found: ${pdfPath}` };
    }
    const bytes = readFileSync(pdfPath);
    if (bytes.length === 0) {
        return { success: false, error: `Cover letter PDF is empty: ${pdfPath}` };
    }

    let targetSelector = selector;
    if (!targetSelector) {
        targetSelector = await page.evaluate(() => {
            const fileInputs = Array.from(document.querySelectorAll('input[type="file"]'));
            const coverInput = fileInputs.find(inp => {
                const text = [
                    inp.name,
                    inp.id,
                    inp.getAttribute('aria-label') || '',
                    inp.closest('label')?.innerText || '',
                    inp.closest('.field, fieldset, div')?.innerText || ''
                ].join(' ').toLowerCase();
                return text.includes('cover');
            });
            if (!coverInput) return null;
            return coverInput.id ? `#${CSS.escape(coverInput.id)}` :
                (coverInput.name ? `input[name="${CSS.escape(coverInput.name)}"]` : 'input[type="file"]');
        });
    }

    if (!targetSelector) {
        return { success: false, error: 'No cover letter file input found on page' };
    }

    const fileName = basename(pdfPath);
    let uploadedViaChooser = false;
    try {
        const attachBtnSelector = await page.evaluate((sel) => {
            const inp = document.querySelector(sel);
            if (!inp) return null;
            let cur = inp.parentElement;
            for (let depth = 0; cur && cur !== document.body && depth < 6; depth++, cur = cur.parentElement) {
                if (cur.querySelectorAll('input[type="file"]').length > 1) break;
                const buttons = Array.from(cur.querySelectorAll('button, [role="button"]'));
                const attachBtn = buttons.find(b => {
                    const txt = (b.innerText || '').toLowerCase().trim();
                    return txt === 'attach' || txt === 'upload' || txt.includes('attach');
                });
                if (attachBtn) {
                    if (attachBtn.id) return `#${CSS.escape(attachBtn.id)}`;
                    attachBtn.setAttribute('data-career-ops-cover-btn', '1');
                    return '[data-career-ops-cover-btn="1"]';
                }
            }
            return null;
        }, targetSelector);

        if (attachBtnSelector) {
            await page.locator(attachBtnSelector).scrollIntoViewIfNeeded().catch(() => {});
            await withUploadLock(async () => {
                const [fileChooser] = await Promise.all([
                    page.waitForEvent('filechooser', { timeout: 5000 }),
                    page.click(attachBtnSelector)
                ]);
                await fileChooser.setFiles({ name: fileName, mimeType: 'application/pdf', buffer: bytes });
                uploadedViaChooser = true;
            });
        }
    } catch {}

    if (!uploadedViaChooser) {
        await page.setInputFiles(targetSelector, { name: fileName, mimeType: 'application/pdf', buffer: bytes });
    }

    const deadline = Date.now() + 8000;
    let verified = false;
    while (Date.now() < deadline) {
        const ready = await page.evaluate(({ sel, expectedName }) => {
            const inp = document.querySelector(sel);
            if (inp?.files?.[0]?.name === expectedName && inp.files[0].size > 0) return true;
            const container = inp?.closest('fieldset, .field, [class*="field"], [class*="upload"], [class*="file"]') || inp?.parentElement?.parentElement || inp?.parentElement;
            const containerText = (container?.innerText || '').toLowerCase();
            if (containerText.includes(expectedName.toLowerCase())) return true;
            const previews = document.querySelectorAll('.file-upload__filename, [class*="filename"], [class*="file-name"], .upload-preview');
            return [...previews].some(el => el.innerText.includes(expectedName));
        }, { sel: targetSelector, expectedName: fileName });
        if (ready) { verified = true; break; }
        await page.waitForTimeout(400);
    }

    if (!verified) return { success: false, error: 'Cover letter upload could not be verified' };
    if (logger) logger(`[Cover Letter Attached] ${fileName} -> ${targetSelector}`);
    return { success: true, pdfPath, fileName, targetSelector };
}
