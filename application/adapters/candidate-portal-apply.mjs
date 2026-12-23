import { BaseApplyAdapter } from './base.mjs';
import { detectHumanVerification } from '../browser/challenge-detector.mjs';
import { installSubmitLock } from '../browser/submit-lock.mjs';
import { detectApplicationPortal } from '../detection/detect-portal.mjs';

/** Shared form contract for candidate portals and their modal application forms. */
export class CandidatePortalApplyAdapter extends BaseApplyAdapter {
    async match(page, url) { return (await detectApplicationPortal(url)).type === this.name; }
    async prepareForm(page) {
        try {
            const verification = await detectHumanVerification(page);
            if (verification.blocked) return verification;
            const state = await page.evaluate(() => {
                const visible = el => Boolean(el.getClientRects().length) && getComputedStyle(el).visibility !== 'hidden';
                // A listing can expose a global search box alongside a one-click Apply button.
                const fields = [...document.querySelectorAll('input:not([type=hidden]), textarea, select')]
                    .filter(el => visible(el) && !el.closest('search, [role=search], [role=searchbox]') &&
                        !el.matches('input[type=search], input[name="search" i], input[id="search" i], input[aria-label^="search" i]'));
                const login = [...document.querySelectorAll('a, button, h1, h2, [role=dialog]')].some(el =>
                    visible(el) && /^(?:log in|login|sign in|sign up|login to apply|sign in to apply)$/i.test(el.innerText.trim()));
                if (login && !fields.some(el => el.type === 'file' || /first.?name|full.?name|resume/i.test(el.name || el.id))) return { blocked: true, status: 'AUTHENTICATION_REQUIRED', provider: 'login_mfa', reason: 'Sign in to this candidate portal in the visible browser' };
                if (fields.length) return { blocked: false, status: 'CLEAR' };
                // An unqualified Apply click can send an AJAX application immediately.
                // Only an explicitly identified dialog opener is safe during staging.
                const opener = [...document.querySelectorAll('button[type=button][aria-haspopup=dialog], button[type=button][data-modal-target]')]
                    .find(el => visible(el) && /apply|application/i.test(el.innerText));
                if (opener) { opener.setAttribute('data-career-ops-open-application', 'true'); return { openDialog: true }; }
                return { blocked: true, status: 'NEEDS_USER_INPUT', reason: 'No verifiable application form or safe dialog opener. Open the application form manually.' };
            });
            if (!state.openDialog) return state;
            await installSubmitLock(page);
            await page.locator('[data-career-ops-open-application=true]').click();
            try { await page.locator('input:not([type=hidden]), textarea, select').first().waitFor({ state: 'visible', timeout: 5000 }); }
            catch { return { blocked: true, status: 'NEEDS_USER_INPUT', reason: 'Application dialog did not expose verifiable fields' }; }
            return await detectHumanVerification(page);
        } catch (error) {
            return {blocked:true,status:'UNABLE_TO_VERIFY',provider:null,reason:error.message};
        }
    }

    async findSubmitButton(page) {
        return page.evaluate(() => {
            const buttons = [...document.querySelectorAll('button, input[type=submit]')];
            const button = buttons.find(el => el.getClientRects().length &&
                /^(?:submit(?: application)?|send application|apply(?: now)?|send interest)$/i.test((el.innerText || el.value || '').trim()) &&
                Boolean(el.closest('form, [role=dialog], [data-application-form]')));
            if (!button) return null;
            button.setAttribute('data-career-ops-final-submit', 'true');
            return { selector: '[data-career-ops-final-submit=true]', text: button.innerText || button.value, disabled: button.disabled || button.getAttribute('aria-disabled') === 'true' };
        });
    }
}
