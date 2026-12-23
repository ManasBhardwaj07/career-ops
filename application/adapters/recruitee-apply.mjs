import { CandidatePortalApplyAdapter } from './candidate-portal-apply.mjs';
export class RecruiteeApplyAdapter extends CandidatePortalApplyAdapter {
    constructor(options = {}) { super('recruitee', options); }
}
