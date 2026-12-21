/**
 * application/validation/validate-application.mjs — Application Form Validator
 *
 * Implements Milestone 3D Part 11:
 *   - Verifies required field completion
 *   - Validates email and phone formats
 *   - Ensures verified resume is attached
 *   - Checks for in-page validation errors
 */

/**
 * Validates the completed form state before proceeding to review.
 */
export async function validateApplication(page, {
    mappedFields = [],
    fillResult = null,
    resumeAttached = false,
    adapter = null
} = {}) {
    const errors = [];
    const warnings = [];
    for (const result of fillResult?.results ?? []) {
        if (!result.success) errors.push(`Could not verify the answer at ${result.selector || result.classification}`);
    }

    // 1. Check required fields and resume attachment
    let hasResumeField = false;
    for (const field of mappedFields) {
        const isResumeUpload = field.classification === 'resume' || (field.type === 'file' && field.classification !== 'cover_letter');
        if (isResumeUpload) {
            hasResumeField = true;
            if (!resumeAttached) {
                errors.push(`Resume file upload (${field.label || field.name || 'Resume'}) is present on the form but no resume was attached`);
                continue;
            }
        }

        if (field.required) {
            if (field.type === 'file') {
                if (field.classification === 'cover_letter' ? field.source !== 'cover_letter:verified_upload' : !resumeAttached) {
                    errors.push(`Required file upload (${field.label || 'Resume'}) is not attached`);
                }
            } else if (!field.mappedValue || field.status !== 'mapped') {
                errors.push(`Required field "${field.label || field.name || field.classification}" has no verified answer`);
            }
        }

        // Format checks
        if (field.classification === 'email' && field.mappedValue) {
            const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
            if (!emailRegex.test(field.mappedValue)) {
                errors.push(`Invalid email format: "${field.mappedValue}"`);
            }
        }

        if (field.classification === 'phone' && field.mappedValue) {
            const cleanPhone = field.mappedValue.replace(/[\s\-\(\)\+]/g, '');
            if (cleanPhone.length < 8 || cleanPhone.length > 15) {
                warnings.push(`Phone number "${field.mappedValue}" has non-standard length`);
            }
        }

        if (field.isSensitive && field.status === 'needs_user_input') {
            warnings.push(`Sensitive question "${field.label}" requires explicit human verification`);
        }
    }

    // 2. In-page DOM validation if page provided
    if (page) {
        try {
            const domCheck = adapter ? await adapter.validateForm(page) : await page.evaluate(() => {
                const invalidEls = Array.from(document.querySelectorAll('input:invalid, select:invalid, textarea:invalid'));
                return {
                    valid: invalidEls.length === 0,
                    inputErrors: invalidEls.map(el => ({ name: el.name || el.id, msg: el.validationMessage }))
                };
            });

            if (!domCheck.valid) {
                for (const err of domCheck.inputErrors || []) {
                    errors.push(`DOM validation failed for ${err.name || 'field'}: ${err.message || err.msg}`);
                }
                errors.push(...(domCheck.bannerErrors || []));
                if (!errors.length) errors.push('The portal could not validate the form');
            }
        } catch (err) {
            errors.push(`Unable to verify form: ${err.message}`);
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        warnings,
        canProceedToReview: errors.length === 0
    };
}
