/**
 * application/adapters/generic-apply.mjs — Generic Form Application Adapter
 *
 * Implements Milestone 3D Part 6:
 *   - Universal fallback adapter for arbitrary employer career portals
 */

import { BaseApplyAdapter } from './base.mjs';

export class GenericApplyAdapter extends BaseApplyAdapter {
    constructor(options = {}) {
        super('generic', options);
    }

    async match(page, url) {
        return true; // Universal fallback
    }

    /**
     * Generic career portals often label final or form-submitting buttons as "Continue" or "Next".
     * Pause safely at ambiguous navigation controls rather than risking an unintended submit.
     */
    async handleNextStep(page) {
        return {
            clicked: false,
            pausedForSafety: true,
            reason: 'Generic form progression paused at ambiguous navigation control'
        };
    }
}
