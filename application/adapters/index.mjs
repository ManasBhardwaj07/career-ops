/**
 * application/adapters/index.mjs — Application Adapter Resolver
 */

import { GreenhouseApplyAdapter } from './greenhouse-apply.mjs';
import { LeverApplyAdapter } from './lever-apply.mjs';
import { AshbyApplyAdapter } from './ashby-apply.mjs';
import { WorkdayApplyAdapter } from './workday-apply.mjs';
import { SmartRecruitersApplyAdapter } from './smartrecruiters-apply.mjs';
import { GenericApplyAdapter } from './generic-apply.mjs';
import { InternshalaApplyAdapter } from './internshala-apply.mjs';
import { InstahyreApplyAdapter } from './instahyre-apply.mjs';
import { WellfoundApplyAdapter } from './wellfound-apply.mjs';
import { CutshortApplyAdapter } from './cutshort-apply.mjs';
import { WorkableApplyAdapter } from './workable-apply.mjs';
import { RecruiteeApplyAdapter } from './recruitee-apply.mjs';
import { HiristApplyAdapter } from './hirist-apply.mjs';
import { PORTAL_TYPES } from '../detection/detect-portal.mjs';

/**
 * Returns an instance of the appropriate adapter for the portal type.
 */
export function getAdapterForPortal(portalType, options = {}) {
    switch (portalType) {
        case PORTAL_TYPES.HIRIST: return new HiristApplyAdapter(options);
        case PORTAL_TYPES.INTERNSHALA: return new InternshalaApplyAdapter(options);
        case PORTAL_TYPES.INSTAHYRE: return new InstahyreApplyAdapter(options);
        case PORTAL_TYPES.WELLFOUND: return new WellfoundApplyAdapter(options);
        case PORTAL_TYPES.CUTSHORT: return new CutshortApplyAdapter(options);
        case PORTAL_TYPES.WORKABLE: return new WorkableApplyAdapter(options);
        case PORTAL_TYPES.RECRUITEE: return new RecruiteeApplyAdapter(options);
        case PORTAL_TYPES.GREENHOUSE:
            return new GreenhouseApplyAdapter(options);
        case PORTAL_TYPES.LEVER:
            return new LeverApplyAdapter(options);
        case PORTAL_TYPES.ASHBY:
            return new AshbyApplyAdapter(options);
        case PORTAL_TYPES.WORKDAY:
            return new WorkdayApplyAdapter(options);
        case PORTAL_TYPES.SMARTRECRUITERS:
            return new SmartRecruitersApplyAdapter(options);
        case PORTAL_TYPES.GENERIC:
        default:
            return new GenericApplyAdapter(options);
    }
}
