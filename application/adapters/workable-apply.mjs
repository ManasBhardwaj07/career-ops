import { CandidatePortalApplyAdapter } from './candidate-portal-apply.mjs';
export class WorkableApplyAdapter extends CandidatePortalApplyAdapter {
    constructor(options = {}) { super('workable', options); }
}
