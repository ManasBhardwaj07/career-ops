import { CandidatePortalApplyAdapter } from './candidate-portal-apply.mjs';
import { detectHumanVerification } from '../browser/challenge-detector.mjs';
import { installSubmitLock } from '../browser/submit-lock.mjs';
import { createHash } from 'node:crypto';
import { DEFAULT_STANDING_POLICY, getStandingPolicyConfig } from '../submission/standing-policy.mjs';
import { getApprovedProfileResume, profileResumeAllowed, verifyProfileResume } from '../documents/profile-resume.mjs';

export async function waitForHiristResumeDownload(page, timeoutMs = 10000) {
    await page.waitForFunction(() => [...document.querySelectorAll('label')].some(label => {
        const match = label.innerText.match(/^Download \(([\d.]+)\s*(?:Bytes|B|KB|MB|GB)\)/i);
        return match && Number(match[1]) > 0;
    }), null, {timeout:timeoutMs});
}

export function hashHiristProfileSnapshot({ accountEmail, noticePeriod, currentCTC }) {
    const clean = value => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
    return createHash('sha256').update(JSON.stringify([accountEmail, noticePeriod, currentCTC].map(clean))).digest('hex');
}

/**
 * Hirist account-based Apply. Default staging remains blocked; explicit profile
 * mode requires a registered document and a fresh account/download comparison.
 */
export class HiristApplyAdapter extends CandidatePortalApplyAdapter {
    constructor(options = {}) {
        super('hirist', options);
        this.supportsProfileResume = true;
        this.requiresScopedConfirmation = true;
        this.profileResumePolicy = options.profileResumePolicy ||
            (process.env.CAREER_OPS_TEST === '1' ? DEFAULT_STANDING_POLICY : getStandingPolicyConfig());
    }

    async prepareForm(page) {
        try {
            const verification = await detectHumanVerification(page);
            if (verification.blocked) return verification;
            const confirmation = await this.detectConfirmation(page);
            if (confirmation?.scope === 'hirist_listing') return { blocked: false, status: 'ALREADY_APPLIED', confirmation };
            await installSubmitLock(page);
            const observed = await page.evaluate(() => {
                const visible = el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden';
                return {
                    authenticated: [...document.querySelectorAll('[data-testid="header-profile-avatar-container"], [data-testid="header-profile-avatar-image"]')].some(visible),
                    applyButtons: [...document.querySelectorAll('button[data-track="apply-job"]')].filter(visible).length,
                    forms: [...document.forms].filter(visible).length,
                    uploads: [...document.querySelectorAll('input[type="file"]')].filter(visible).length
                };
            });
            if (!observed.authenticated) return {
                blocked: true, status: 'AUTHENTICATION_REQUIRED', provider: 'login_mfa',
                reason: 'Hirist sign-in is not verified. Sign in in the visible Career-Ops Edge window; no Apply button was clicked.'
            };
            if (profileResumeAllowed(this.name, this.profileResumePolicy) && !observed.uploads) {
                const registered = getApprovedProfileResume(this.name, this.profileResumePolicy);
                if (registered) return { blocked: false, status: 'CLEAR', observed, profileResumeMode: true };
            }
            return {
                blocked: true, status: 'NEEDS_USER_INPUT', provider: null, observed,
                reason: observed.forms || observed.uploads
                    ? 'Hirist form scope is unverified: cannot establish a per-application tailored resume upload without changing the account default. Upload and Apply remain blocked.'
                    : 'Hirist is signed in, but only account-based Apply controls are available. No per-application review form or tailored PDF upload is exposed; Apply may submit the saved profile. No button was clicked.'
            };
        } catch (error) {
            return { blocked: true, status: 'UNABLE_TO_VERIFY', provider: null, reason: error.message };
        }
    }

    async attachResume() {
        return { success: false, error: 'Hirist per-application resume upload is unverified; refusing to change the account-wide default resume' };
    }

    async validateForm(page) {
        if (this.profileResumeProof?.verified && profileResumeAllowed(this.name, this.profileResumePolicy)) {
            return super.validateForm(page);
        }
        return { valid: false, inputErrors: [], bannerErrors: ['Hirist application form and per-application resume scope are unverified'] };
    }

    async findSubmitButton(page) {
        if (!this.profileResumeProof?.verified || !profileResumeAllowed(this.name, this.profileResumePolicy)) return null;
        const check = await detectHumanVerification(page);
        if (check.blocked || await this.detectConfirmation(page)) return null;
        await verifyProfileResume(page, this, this.options.resumeVersion, this.profileResumePolicy);
        if (await page.locator('[role="dialog"]:visible').count()) return super.findSubmitButton(page);
        return page.evaluate(() => {
            const button = [...document.querySelectorAll('button[data-track="apply-job"]')]
                .find(el => el.getClientRects().length && !el.disabled && el.innerText.trim() === 'Apply');
            if (!button) return null;
            button.setAttribute('data-career-ops-hirist-submit', 'true');
            return { selector: '[data-career-ops-hirist-submit=true]', text: 'Apply', disabled: false };
        });
    }
    async handleNextStep() { return { clicked: false, reason: 'Hirist Apply is reserved for authorized submission' }; }

    async detectConfirmation(page) {
        const expected = String(this.options.job?.source_job_id || '').match(/(\d+)$/)?.[1] ||
            String(this.options.job?.job_url || '').match(/-(\d+)(?:\?|$)/)?.[1];
        if (!expected) return null;
        return page.evaluate(expectedId => {
            const u = new URL(location.href);
            const avatar = document.querySelector('[data-testid="header-profile-avatar-container"]');
            if (u.protocol !== 'https:' || !['hirist.com','www.hirist.com','hirist.tech','www.hirist.tech'].includes(u.hostname) ||
                !avatar?.getClientRects().length) return null;
            const applied = [...document.querySelectorAll('button[data-track="apply-job"]')]
                .some(el => el.disabled && el.getClientRects().length && el.innerText.trim() === 'Applied');
            const listingId = u.pathname.match(/^\/j\/.*-(\d+)\/?$/)?.[1];
            const receipt = u.pathname === '/job/applied' && u.searchParams.get('jobId') === expectedId &&
                /Your application has been submitted successfully!/i.test(document.body.innerText);
            if (!(listingId === expectedId && applied) && !receipt) return null;
            return { confirmed: true, matchedPhrase: receipt ? 'Hirist job-scoped receipt' : 'Hirist Applied control on exact listing',
                jobId: expectedId, scope: receipt ? 'hirist_receipt' : 'hirist_listing', url: u.href,
                confirmationReference: `hirist:${expectedId}` };
        }, expected);
    }

    async inspectProfileResume(page) {
        if (this.options.profileResumeInspector) return this.options.profileResumeInspector(page);
        const context = page.context(); const created = []; const preserve = new Set(); const popupHandlers = [];
        const open = async url => {
            for (const existing of context.pages()) {
                let host; try { host = new URL(existing.url()).hostname; } catch { continue; }
                if (!['hirist.com','www.hirist.com'].includes(host)) continue;
                const gate = await detectHumanVerification(existing);
                if (gate.blocked) throw new Error(`Profile inspection blocked (${gate.status}) in an existing Hirist tab: ${gate.reason}`);
            }
            // Fresh server state, without reloading or altering a user's edit tab.
            const tab = await context.newPage(); created.push(tab);
            await tab.goto(url, {waitUntil:'load'});
            const check = await detectHumanVerification(tab);
            if (check.blocked) { preserve.add(tab); throw new Error(`Profile inspection blocked (${check.status}) at ${url}: ${check.reason}`); }
            return tab;
        };
        try {
            const profile = await open('https://www.hirist.com/myprofile');
            await profile.getByText('Notice period:', {exact:true}).waitFor({timeout:10000});
            const fields = await profile.evaluate(() => {
                const text = document.body.innerText;
                return { accountEmail: text.match(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/i)?.[0],
                    noticePeriod: text.match(/Notice period:\s*([^\n]+)/i)?.[1],
                    currentCTC: text.match(/Annual Current Salary:\s*([^\n]+)/i)?.[1] };
            });
            if (!fields.accountEmail || !fields.noticePeriod || !fields.currentCTC) throw new Error('Cannot verify Hirist saved account fields');
            const editor = await open('https://www.hirist.com/registration/addPersonalDetails');
            // Hirist initially renders a clickable "Download (0 Bytes)" while
            // the saved document metadata is still loading.
            await waitForHiristResumeDownload(editor);
            const downloadControl = editor.locator('label').filter({hasText:/^Download \(/});
            if (await downloadControl.count() !== 1) throw new Error('Cannot identify exactly one saved resume download control');
            const gate = await detectHumanVerification(editor);
            if (gate.blocked) { preserve.add(editor); throw new Error(`Profile inspection blocked (${gate.status}): ${gate.reason}`); }
            const ownPopup = popup => created.push(popup);
            editor.on('popup', ownPopup); popupHandlers.push([editor, ownPopup]);
            const [download] = await Promise.all([editor.waitForEvent('download',{timeout:10000}), downloadControl.click()]);
            const stream = await download.createReadStream(); const chunks = []; let size = 0;
            for await (const chunk of stream) {
                size += chunk.length; if (size > 10 * 1024 * 1024) throw new Error('Saved profile resume exceeds inspection size limit');
                chunks.push(chunk);
            }
            return { ...fields, filename: download.suggestedFilename(), bytes: Buffer.concat(chunks),
                profileSnapshotSha256: hashHiristProfileSnapshot(fields) };
        } finally {
            for (const [tab, handler] of popupHandlers) tab.off('popup', handler);
            for (const tab of created) if (!preserve.has(tab)) await tab.close().catch(() => {});
        }
    }
}
