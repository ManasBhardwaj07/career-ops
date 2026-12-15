/**
 * application/adapters/base.mjs — Base Application Adapter Contract
 *
 * Implements Milestone 3D Part 6:
 *   - Common interface for platform-specific and generic application adapters
 */

import { detectFields } from '../detection/detect-fields.mjs';
import { fillApplicationFields } from '../autofill/fill-fields.mjs';
import { attachResume } from '../documents/attach-resume.mjs';
import { installSubmitLock } from '../browser/submit-lock.mjs';

export class BaseApplyAdapter {
    constructor(name, options = {}) {
        this.name = name;
        this.options = options;
    }

    /**
     * Checks if page matches this adapter.
     */
    async match(page, url) {
        return false;
    }

    /**
     * Discovers all form fields on current page.
     */
    async detectFields(page) {
        return detectFields(page);
    }

    /**
     * Populates fields with verified candidate answers.
     */
    async fill(page, mappedFields) {
        return fillApplicationFields(page, mappedFields, this.options);
    }

    /**
     * Uploads candidate resume.
     */
    async attachResume(page, resumeOptions) {
        return attachResume(page, { ...resumeOptions, ...this.options });
    }

    /**
     * Inspects DOM for required fields and validation errors.
     */
    async validateForm(page) {
        return page.evaluate(() => {
            const errors = [];
            const invalidInputs = Array.from(document.querySelectorAll('input:invalid, select:invalid, textarea:invalid'));
            invalidInputs.forEach(inp => {
                errors.push({
                    name: inp.name || inp.id,
                    message: inp.validationMessage || 'Invalid input value'
                });
            });

            const errorBanners = Array.from(document.querySelectorAll('.error, .error-message, [class*="error"], [role="alert"]'));
            const bannerTexts = errorBanners
                .map(b => b.innerText.trim())
                .filter(t => t.length > 0 && t.length < 200);

            return {
                valid: errors.length === 0 && bannerTexts.length === 0,
                inputErrors: errors,
                bannerErrors: bannerTexts
            };
        });
    }

    /**
     * Clicks a verified non-submit "Next" / "Continue" control on multi-step forms if present.
     * Never clicks type="submit" controls and blocks any accidental form submit event.
     */
    async handleNextStep(page) {
        await installSubmitLock(page);
        return page.evaluate(async () => {
            const buttons = Array.from(document.querySelectorAll('button, input[type="button"], a.btn, [role="button"]'));
            const isNavText = (el) => {
                const text = (el.innerText || el.value || '').toLowerCase().trim();
                return text === 'next' || text === 'continue' || text.includes('next step') || text === 'review';
            };
            const isSubmitControl = (el) => {
                const tag = el.tagName;
                const explicitType = (el.getAttribute('type') || '').toLowerCase().trim();
                if (el.hasAttribute('formaction')) return true;
                if (tag === 'INPUT') return explicitType === 'submit';
                if (tag === 'BUTTON') {
                    // In HTML, <button> without type inside a <form> defaults to type="submit".
                    if (explicitType === 'submit') return true;
                    if (!explicitType && el.closest('form')) return true;
                    return el.type === 'submit';
                }
                return false;
            };

            const candidate = buttons.find(b => !b.disabled && isNavText(b));
            if (!candidate) return { clicked: false };

            const buttonText = (candidate.innerText || candidate.value || '').trim();
            if (isSubmitControl(candidate)) {
                return {
                    clicked: false,
                    skippedSubmitControl: true,
                    buttonText,
                    reason: `Skipped "${buttonText}" because it is a submit control`
                };
            }

            const lock = window[Symbol.for('career-ops.submit-lock')];
            const before = lock.blocked;
            candidate.click();
            await new Promise(resolve => setTimeout(resolve, 0));
            if (lock.blocked > before) {
                return {
                    clicked: false,
                    blockedSubmit: true,
                    buttonText,
                    reason: `Blocked "${buttonText}" because clicking it triggered a form submit event`
                };
            }

            return { clicked: true, buttonText };
        });
    }

    /**
     * Locates submit button.
     */
    async findSubmitButton(page) {
        return page.evaluate(() => {
            const buttons = Array.from(document.querySelectorAll('button, input[type="submit"]'));
            const submitBtn = buttons.find(b => {
                const text = (b.innerText || b.value || '').toLowerCase().trim();
                const isSubmitType = b.type === 'submit';
                return isSubmitType || text === 'submit' || text === 'submit application' || text === 'apply' || text.includes('submit');
            });

            if (!submitBtn) return null;
            return {
                selector: submitBtn.id ? `#${CSS.escape(submitBtn.id)}` :
                         (submitBtn.name ? `[name="${CSS.escape(submitBtn.name)}"]` : 'button[type="submit"]'),
                text: submitBtn.innerText || submitBtn.value,
                disabled: Boolean(submitBtn.disabled)
            };
        });
    }

    /**
     * Inspects current page for submission confirmation / receipt.
     */
    async detectConfirmation(page) {
        return page.evaluate(() => {
            const rawText = document.body ? document.body.innerText : '';
            const bodyText = rawText.toLowerCase();
            const confirmationPhrases = [
                'thank you for applying',
                'application submitted',
                'application has been submitted',
                'application received',
                'we have received your application',
                'successfully submitted'
            ];

            const foundPhrase = confirmationPhrases.find(p => bodyText.includes(p));
            if (!foundPhrase) return null;

            // Extract potential confirmation reference / ID preserving original casing
            const refMatch = rawText.match(/(?:confirmation|reference|application|submission)(?:\s+(?:reference|number|id|code|#))*\s*[:#]\s*([a-z0-9\-_]{5,40})/i);
            const confirmationRef = refMatch ? refMatch[1].trim() : null;

            return {
                confirmed: true,
                matchedPhrase: foundPhrase,
                confirmationReference: confirmationRef,
                url: window.location.href
            };
        });
    }
}
