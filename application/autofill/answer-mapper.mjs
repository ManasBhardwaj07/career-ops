/**
 * application/autofill/answer-mapper.mjs — Verified Candidate Field Mapper
 *
 * Implements Milestone 3D Part 8:
 *   - Maps detected form fields to verified candidate facts and confirmed candidate answers
 *   - Strictly prevents hallucinated or unverified personal / legal answers
 *   - Enforces mandatory human confirmation for legal attestations, work auth, and sponsorship
 */

import { isVerifiedFact, loadCandidateProfiles, profileValue } from '../../config/candidate-profile.mjs';
import { FIELD_CLASSIFICATIONS } from '../detection/classify-fields.mjs';
import {
    CANONICAL_INTENTS,
    getAnswerForIntent
} from '../answers/bank.mjs';
import {
    getApplication,
    updateApplicationExecution,
    upsertCandidateAnswer,
    logApplicationEvent
} from '../../db/repo.mjs';

const FOREIGN_COUNTRY_REGEX = /\b(?:us|u\.s\.|usa|united states|uk|united kingdom|england|canada|eu|europe|european union|france|french|germany|german|spain|italy|netherlands|ireland|sweden|switzerland|poland|singapore|australia|new zealand|japan|uae|dubai|brazil|mexico)\b/i;
const FOREIGN_CURRENCY_REGEX = /\b(?:eur|euro|euros|usd|gbp|cad|aud|sgd|aed|chf|jpy|pln|sek|brl)\b|[€$£¥]/i;
const INDIAN_CURRENCY_REGEX = /\b(?:inr|lpa|lakhs?|crores?|rupees?)\b|₹/i;
const LAST_WORKING_DAY_INTENT = 'last_working_day';

function normalizeQuestionSignature(text = '') {
    const stopWords = new Set([
        'what', 'is', 'are', 'your', 'you', 'do', 'does', 'have', 'has', 'how', 'many',
        'much', 'please', 'specify', 'enter', 'provide', 'tell', 'us', 'about', 'the',
        'a', 'an', 'in', 'of', 'with', 'for', 'to', 'on', 'at', 'this', 'that'
    ]);
    const tokens = String(text || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(t => t.length > 0 && !stopWords.has(t));
    if (tokens.length === 0) return '';
    return Array.from(new Set(tokens)).sort().join(' ');
}

const CLASSIFICATION_TO_INTENT = {
    [FIELD_CLASSIFICATIONS.COVER_LETTER]: CANONICAL_INTENTS.COVER_LETTER,
    [FIELD_CLASSIFICATIONS.NOTICE_PERIOD]: CANONICAL_INTENTS.NOTICE_PERIOD,
    [FIELD_CLASSIFICATIONS.WORK_AUTHORIZATION]: CANONICAL_INTENTS.WORK_AUTH,
    [FIELD_CLASSIFICATIONS.RELOCATION]: CANONICAL_INTENTS.RELOCATE,
    [FIELD_CLASSIFICATIONS.CURRENT_CTC]: CANONICAL_INTENTS.CURRENT_CTC,
    [FIELD_CLASSIFICATIONS.EXPECTED_CTC]: CANONICAL_INTENTS.EXPECTED_CTC,
    [FIELD_CLASSIFICATIONS.SALARY]: CANONICAL_INTENTS.EXPECTED_CTC,
    [FIELD_CLASSIFICATIONS.TOTAL_EXPERIENCE]: CANONICAL_INTENTS.TOTAL_EXPERIENCE
};

export function detectIntentFromField(field = {}) {
    const txt = `${field.name || ''} ${field.id || ''} ${field.label || ''}`.toLowerCase();
    // Check explicit current vs expected CTC before generic classification mapping
    if (/\b(?:current|present|last\s*drawn|existing)\s*(?:ctc|salary|compensation|pay)\b/i.test(txt)) {
        return CANONICAL_INTENTS.CURRENT_CTC;
    }
    if (/\b(?:expected|desired|target)\s*(?:ctc|salary|compensation|pay)\b/i.test(txt)) {
        return CANONICAL_INTENTS.EXPECTED_CTC;
    }
    // A past last-working-day question is distinct from future availability or notice period.
    if (/\b(?:last working (?:day|date)|last day (?:of|at) (?:work|employment)|date of (?:leaving|relieving)|employment end date|previous (?:job|employer|employment) end date)\b/i.test(txt.replace(/[-_\s]+/g, ' '))) return LAST_WORKING_DAY_INTENT;
    // Date fields asking for earliest start map to availability_date, not text notice_period.
    if (field.type === 'date') {
        if (txt.includes('start') || txt.includes('join') || txt.includes('availab')) {
            return CANONICAL_INTENTS.AVAILABILITY_DATE;
        }
        return null;
    }
    if (CLASSIFICATION_TO_INTENT[field.classification]) {
        return CLASSIFICATION_TO_INTENT[field.classification];
    }
    if (txt.includes('about yourself') || txt.includes('bio') || txt.includes('introduce yourself')) return CANONICAL_INTENTS.TELL_ME_ABOUT_YOURSELF;
    if (txt.includes('cover letter')) return CANONICAL_INTENTS.COVER_LETTER;
    if (txt.includes('message to hiring') || txt.includes('note to hiring') || txt.includes('additional info')) return CANONICAL_INTENTS.MESSAGE_TO_HIRING_TEAM;
    if (txt.includes('why') && (txt.includes('company') || txt.includes('us') || txt.includes('join'))) return CANONICAL_INTENTS.WHY_COMPANY;
    if (/why.*(?:hire|hired)|brief.*pitch/.test(txt)) return CANONICAL_INTENTS.WHY_ROLE;
    if (txt.includes('why') && (txt.includes('role') || txt.includes('position'))) return CANONICAL_INTENTS.WHY_ROLE;
    if (txt.includes('best work') || txt.includes('proudest') || txt.includes('favorite project')) return CANONICAL_INTENTS.BEST_WORK;
    if (txt.includes('notice period') || txt.includes('how soon can you start')) return CANONICAL_INTENTS.NOTICE_PERIOD;
    if (txt.includes('expected ctc') || txt.includes('expected salary') || txt.includes('compensation expectations')) return CANONICAL_INTENTS.EXPECTED_CTC;
    if (txt.includes('current ctc') || txt.includes('current salary') || txt.includes('last drawn')) return CANONICAL_INTENTS.CURRENT_CTC;
    if (txt.includes('relocat')) return CANONICAL_INTENTS.RELOCATE;
    if (txt.includes('work auth') || txt.includes('legally authorized')) return CANONICAL_INTENTS.WORK_AUTH;
    const isToolExp = /\bexperience\s+(?:with|in|using)\s+(?!software|full[- ]?stack|backend|frontend|web|engineering|development|similar)\w+/i.test(txt);
    if (!isToolExp && (txt.includes('total experience') || txt.includes('years of experience'))) return CANONICAL_INTENTS.TOTAL_EXPERIENCE;
    if (txt.includes('portfolio') || txt.includes('github') || txt.includes('personal link')) return CANONICAL_INTENTS.PORTFOLIO_LINKS;
    return null;
}

/**
 * Standard candidate verified profile lookup derived from verified SQLite facts.
 */
export function buildCandidateFactProfile(candidateFacts = []) {
    const profile = {
        fullName: null,
        firstName: null,
        lastName: null,
        email: null,
        phone: null,
        location: null,
        pronouns: null,
        country: null,
        linkedin: null,
        github: null,
        portfolio: null,
        currentCompany: null,
        currentTitle: null,
        school: null,
        degree: null,
        gradYear: null,
        gradDate: null,
        cgpa: null,
        totalExperienceMonths: null,
        totalExperienceYears: null,
        noticePeriodDays: null,
        lastWorkingDay: null,
        expectedCtcLpa: null,
        expectedCtcInr: null,
        currentCtcLpa: null,
        currentCtcInr: null,
        workAuthIndia: null,
        requiresSponsorshipIndia: null,
        openToRelocation: null,
        preferredLocations: [],
        hyderabadRelocationConfirmed: null
    };

    // Populate strictly from verified SQLite candidate_facts
    for (const f of candidateFacts) {
        if (!isVerifiedFact(f) || f.value === null || f.value === undefined || f.value === '') continue;
        if (f.identifier === 'contact-email' || f.identifier === 'email') profile.email = f.value;
        if (f.identifier === 'contact-phone' || f.identifier === 'phone') profile.phone = f.value;
        if (f.identifier === 'contact-location' || f.identifier === 'location') profile.location = f.value;
        if (f.identifier === 'preferred_pronouns' || f.identifier === 'pronouns') profile.pronouns = f.value;
        if (f.identifier === 'contact-country' || f.identifier === 'country') profile.country = f.value;
        if (f.identifier === 'link-linkedin' || f.identifier === 'linkedin') profile.linkedin = f.value;
        if (f.identifier === 'link-github' || f.identifier === 'github') profile.github = f.value;
        if (f.identifier === 'link-portfolio' || f.identifier === 'portfolio') profile.portfolio = f.value;
        if (f.identifier === 'full_name' || f.identifier === 'name') {
            profile.fullName = f.value;
            const parts = f.value.trim().split(/\s+/);
            profile.firstName = parts[0] || '';
            profile.lastName = parts.slice(1).join(' ') || '';
        }
        if (f.identifier === 'first_name') profile.firstName = f.value;
        if (f.identifier === 'last_name') profile.lastName = f.value;
        if (f.identifier === 'degree-btech-cse' || f.identifier === 'degree' || f.identifier === 'college_degree') profile.degree = f.value;
        if (f.identifier === 'school' || f.identifier === 'college_name' || f.identifier === 'university') profile.school = f.value;
        if (f.identifier === 'cgpa' || f.identifier === 'college_cgpa') profile.cgpa = String(f.value);
        if (f.identifier === 'grad_year' || f.identifier === 'college_graduation_year') profile.gradYear = String(f.value);
        if (f.identifier === 'total_experience_months' || f.identifier === 'total_months') profile.totalExperienceMonths = Number(f.value);
        if (f.identifier === 'total_experience_years' || f.identifier === 'total_years') profile.totalExperienceYears = Number(f.value);
        if (f.identifier === 'notice_period_days') profile.noticePeriodDays = Number(f.value);
        if (['last_working_day', 'last-working-day'].includes(f.identifier)) profile.lastWorkingDay = f.value;
        if (f.identifier === 'expected_ctc_lpa') profile.expectedCtcLpa = Number(f.value);
        if (f.identifier === 'expected_ctc_exact_inr') profile.expectedCtcInr = Number(f.value);
        if (f.identifier === 'current_ctc_lpa') profile.currentCtcLpa = Number(f.value);
        if (f.identifier === 'current_ctc_exact_inr') profile.currentCtcInr = Number(f.value);
        if (f.identifier === 'work_authorization_india') profile.workAuthIndia = Boolean(f.value === true || f.value === 'true' || f.value === 1 || f.value === '1');
        if (f.identifier === 'requires_sponsorship_india') profile.requiresSponsorshipIndia = Boolean(f.value === true || f.value === 'true' || f.value === 1 || f.value === '1');
        if (f.identifier === 'open_to_relocation') profile.openToRelocation = Boolean(f.value === true || f.value === 'true' || f.value === 1 || f.value === '1');
    }

    // Earlier profiles take precedence per field. Missing or unverified entries fall through.
    for (const local of loadCandidateProfiles()) {
        const identity = local.identity || local.candidate || {};
        profile.selfIdentification ??= {};
        for (const key of ['gender', 'race_ethnicity', 'hispanic_latino', 'veteran_status']) {
            const answer = local.sensitive?.[key];
            if (answer?.verified === true && answer.reusable === true && answer.is_sensitive === true) {
                profile.selfIdentification[key] ||= profileValue(answer);
            }
        }
        profile.fullName ||= profileValue(identity.full_name);
        profile.firstName ||= profileValue(identity.first_name);
        profile.lastName ||= profileValue(identity.last_name);
        profile.email ||= profileValue(identity.email);
        profile.phone ||= profileValue(identity.phone);

        const country = profileValue(identity.current_country) || profileValue(identity.address?.country);
        profile.country ||= country;
        if (!profile.location) {
            const city = profileValue(identity.current_city) || profileValue(identity.address?.city);
            const state = profileValue(identity.current_state) || profileValue(identity.address?.region);
            profile.location = [city, state, country].filter(Boolean).join(', ') || null;
        }
        if (!profile.country && profile.location && /\bindia\b/i.test(profile.location)) {
            profile.country = 'India';
        }
        profile.pronouns ||= profileValue(identity.preferred_pronouns) || profileValue(identity.pronouns);
        if (profile.workAuthIndia === null) {
            const wa = profileValue(identity.work_authorization_india);
            if (typeof wa === 'boolean') profile.workAuthIndia = wa;
        }

        const links = local.links || local.candidate?.links || {};
        profile.linkedin ||= profileValue(links.linkedin) || profileValue(links.linkedin_url);
        profile.github ||= profileValue(links.github) || profileValue(links.github_url);
        profile.portfolio ||= profileValue(links.portfolio) || profileValue(links.portfolio_url);

        const edu = local.education || {};
        profile.school ||= profileValue(edu.college_name) || profileValue(edu.university) || profileValue(edu.school);
        if (!profile.degree) {
            const deg = profileValue(edu.college_degree);
            const major = profileValue(edu.college_major);
            profile.degree = deg && major ? `${deg} in ${major}` : (deg || null);
        }
        const gradYr = profileValue(edu.college_graduation_year);
        if (!profile.gradYear && gradYr !== null && gradYr !== undefined) profile.gradYear = String(gradYr);
        if (!profile.gradDate && gradYr) {
            const gradMo = profileValue(edu.college_graduation_month);
            profile.gradDate = gradMo ? `${gradMo} ${gradYr}` : String(gradYr);
        }
        const cgpaVal = profileValue(edu.college_cgpa);
        if (!profile.cgpa && cgpaVal !== null && cgpaVal !== undefined) profile.cgpa = String(cgpaVal);

        const exp = local.experience || {};
        if (profile.totalExperienceMonths === null) {
            const m = profileValue(exp.total_experience_months);
            if (typeof m === 'number' && Number.isFinite(m)) profile.totalExperienceMonths = m;
        }
        if (profile.totalExperienceYears === null) {
            const y = profileValue(exp.total_experience_years);
            if (typeof y === 'number' && Number.isFinite(y)) profile.totalExperienceYears = y;
        }

        const comp = local.compensation || {};
        const sens = local.sensitive || {};
        if (profile.expectedCtcLpa === null) {
            const v = profileValue(comp.expected_ctc_lpa);
            if (typeof v === 'number' && Number.isFinite(v)) profile.expectedCtcLpa = v;
        }
        if (profile.expectedCtcInr === null) {
            const v = profileValue(sens.expected_ctc_exact_inr);
            if (typeof v === 'number' && Number.isFinite(v)) profile.expectedCtcInr = v;
        }
        if (profile.currentCtcLpa === null) {
            const v = profileValue(comp.current_ctc_lpa);
            if (typeof v === 'number' && Number.isFinite(v)) profile.currentCtcLpa = v;
        }
        if (profile.currentCtcInr === null) {
            const v = profileValue(sens.current_ctc_exact_inr);
            if (typeof v === 'number' && Number.isFinite(v)) profile.currentCtcInr = v;
        }
        if (profile.noticePeriodDays === null) {
            const n = profileValue(comp.notice_period_days);
            if (typeof n === 'number' && Number.isFinite(n)) profile.noticePeriodDays = n;
        }
        if (profile.requiresSponsorshipIndia === null) {
            const sp = profileValue(sens.requires_sponsorship_india);
            if (typeof sp === 'boolean') profile.requiresSponsorshipIndia = sp;
        }

        const prefs = local.preferences || {};
        if (profile.openToRelocation === null) {
            const rel = profileValue(prefs.open_to_relocation);
            if (typeof rel === 'boolean') profile.openToRelocation = rel;
        }
        if (profile.preferredLocations.length === 0) {
            const locs = profileValue(prefs.preferred_locations);
            if (Array.isArray(locs)) profile.preferredLocations = locs.map(String);
        }
        if (profile.hyderabadRelocationConfirmed === null) {
            const hyd = profileValue(prefs.hyderabad_relocation_confirmed);
            if (typeof hyd === 'boolean') profile.hyderabadRelocationConfirmed = hyd;
        }
    }

    if (profile.fullName && (!profile.firstName || !profile.lastName)) {
        const [first, ...last] = profile.fullName.trim().split(/\s+/);
        profile.firstName ||= first;
        profile.lastName ||= last.join(' ');
    }

    return profile;
}

/**
 * Validates semantic agreement between the question/field and the candidate answer.
 * Strictly prevents cross-domain pollution (e.g. location in experience, salary in notice period).
 */
export function validateSemanticCompatibility(field, mappedValue, source) {
    if (!mappedValue) return { valid: true };

    const labelAndName = `${field.label || ''} ${field.name || ''} ${field.id || ''}`.toLowerCase();
    const strVal = String(mappedValue).trim();
    const sourceStr = String(source || '').toLowerCase();

    // 1. Prohibit Location values for Non-Location questions (Experience, Notice, Salary, Role, Company)
    const isLocationSource = sourceStr.includes('location') || sourceStr.includes('contact-location');
    const isExperienceQuestion = /\b(?:experience|years|months|duration|capacity)\b/i.test(labelAndName);
    const isNoticeQuestion = /\b(?:notice|availability|start date|joining)\b/i.test(labelAndName);
    const isSalaryQuestion = /\b(?:salary|ctc|compensation|lpa|inr|stipend)\b/i.test(labelAndName);

    if (isLocationSource) {
        if (isExperienceQuestion) {
            return {
                valid: false,
                reason: `Semantic mismatch: field "${field.label || field.name}" inquires about work experience, but candidate fact is a location ("${strVal}").`
            };
        }
        if (isNoticeQuestion) {
            return {
                valid: false,
                reason: `Semantic mismatch: field "${field.label || field.name}" inquires about notice period, but candidate fact is a location ("${strVal}").`
            };
        }
        if (isSalaryQuestion) {
            return {
                valid: false,
                reason: `Semantic mismatch: field "${field.label || field.name}" inquires about salary, but candidate fact is a location ("${strVal}").`
            };
        }
    }

    // 2. Prohibit Salary values for Non-Salary questions
    const isSalarySource = sourceStr.includes('salary') || sourceStr.includes('ctc') || sourceStr.includes('compensation');
    if (isSalarySource && !isSalaryQuestion) {
        return {
            valid: false,
            reason: `Semantic mismatch: field "${field.label || field.name}" is not a compensation question, but candidate fact provides salary data.`
        };
    }

    // 3. Prohibit Experience values for Location questions
    const isExperienceSource = /^(?:candidate_facts:(?:experience|total_experience|exp_)|answer_bank:ans_total_experience)/.test(sourceStr);
    const isLocationQuestion = /\b(?:city|address|location|state|country|postal|zip)\b/i.test(labelAndName) && !isExperienceQuestion;
    if (isExperienceSource && isLocationQuestion) {
        return {
            valid: false,
            reason: `Semantic mismatch: field "${field.label || field.name}" inquires about location, but candidate fact provides experience data.`
        };
    }

    // 4. Validate Location classification against Experience labels
    if (field.classification === FIELD_CLASSIFICATIONS.LOCATION && isExperienceQuestion) {
        return {
            valid: false,
            reason: `Semantic mismatch: field classified as location but label "${field.label || field.name}" explicitly inquires about work experience.`
        };
    }

    // 5. Date fields require strict YYYY-MM-DD format
    if ((field.type || '').toLowerCase() === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(strVal)) {
        return {
            valid: false,
            reason: `Semantic mismatch: date field "${field.label || field.name}" requires YYYY-MM-DD format, got "${strVal}".`
        };
    }

    // 6. Number fields require numeric values
    if ((field.type || '').toLowerCase() === 'number' && !/^\d+(?:\.\d+)?$/.test(strVal)) {
        return {
            valid: false,
            reason: `Semantic mismatch: numeric field "${field.label || field.name}" requires a number, got "${strVal}".`
        };
    }

    // 7. Total experience cannot answer tool-specific experience questions
    const experiencePrompt = labelAndName.replace(/\bexperience in (?:a |an |the )?(?:similar|related|comparable|relevant) (?:role|capacity|position)\b/gi, 'experience');
    const isToolSpecificExp = /\bexperience\s+(?:with|in|using)\s+(?!software|full[- ]?stack|backend|frontend|web|engineering|development|similar)\w+/i.test(experiencePrompt) ||
        /\byears\s+of\s+(?!total|overall|work|relevant|professional|industry|software|full[- ]?stack|backend|frontend|engineering|development)\w+\s+experience\b/i.test(labelAndName);
    if (isExperienceSource && isToolSpecificExp) {
        return {
            valid: false,
            reason: `Semantic mismatch: tool-specific experience question "${field.label || field.name}" cannot be answered with total work experience.`
        };
    }

    // 8. Expected CTC cannot answer current / last-drawn CTC questions
    if (sourceStr.includes('expected_ctc') && /\b(?:current|present|last\s*drawn|existing)\s*(?:ctc|salary|compensation|pay)\b/i.test(labelAndName)) {
        return {
            valid: false,
            reason: `Semantic mismatch: current/last-drawn CTC question "${field.label || field.name}" cannot use expected CTC.`
        };
    }

    // 9. Foreign country work authorization / sponsorship cannot be answered with India-specific facts
    const isIndiaAuthorizationFact = /^candidate_facts:(?:work_authorization_india|requires_sponsorship_india)$/.test(sourceStr);
    if (isIndiaAuthorizationFact && FOREIGN_COUNTRY_REGEX.test(labelAndName) && !/\bindia\b/i.test(labelAndName)) {
        return {
            valid: false,
            reason: `Semantic mismatch: foreign work authorization/sponsorship question "${field.label || field.name}" cannot use India-specific authorization.`
        };
    }

    // 10. Foreign currency salary question cannot be answered with INR/LPA pay
    if ((sourceStr.includes('ctc') || sourceStr.includes('salary')) && FOREIGN_CURRENCY_REGEX.test(labelAndName) && !INDIAN_CURRENCY_REGEX.test(labelAndName)) {
        return {
            valid: false,
            reason: `Semantic mismatch: foreign currency compensation question "${field.label || field.name}" cannot use INR/LPA pay.`
        };
    }

    return { valid: true };
}

/**
 * Maps an array of detected fields to candidate values or identifies fields needing user input.
 */
export function mapFieldsToCandidateData(detectedFields = [], {
    candidateFacts = [],
    candidateAnswers = [],
    resumePath = null,
    applicationId = null,
    db = null
} = {}) {
    const profile = buildCandidateFactProfile(candidateFacts);

    // Build index of confirmed candidate answers:
    // Strictly isolate application-scoped answers from global candidate answers
    const appAnswersMap = new Map();
    const globalAnswersMap = new Map();
    const globalSignatureMap = new Map();

    for (const a of candidateAnswers) {
        if (!a.confirmed_by_user) continue;

        if (a.question_key.startsWith('app:')) {
            if (applicationId && a.question_key.startsWith(`app:${applicationId}:`)) {
                const strippedKey = a.question_key.slice(`app:${applicationId}:`.length).toLowerCase();
                appAnswersMap.set(strippedKey, a);
                if (a.question_text) appAnswersMap.set(a.question_text.toLowerCase().trim(), a);
            }
            // Other applications' scoped answers are strictly excluded
        } else {
            globalAnswersMap.set(a.question_key.toLowerCase(), a);
            if (a.question_text) {
                globalAnswersMap.set(a.question_text.toLowerCase().trim(), a);
                const sig = normalizeQuestionSignature(a.question_text);
                if (sig) globalSignatureMap.set(sig, a);
            }
        }
    }

    const mappings = [];
    const unknownRequiredFields = [];
    const sensitiveFieldsNeedingConfirmation = [];

    for (const field of detectedFields) {
        let mappedValue = null;
        let source = null;
        let status = 'unmapped';
        let reason = null;

        // Skip hidden inputs that are not CSRF or framework tokens
        if (field.type === 'hidden') {
            mappings.push({
                ...field,
                mappedValue: field.currentValue,
                source: 'existing_dom',
                status: 'skipped_hidden'
            });
            continue;
        }

        // 0. Check application-scoped answers first (explicit user answers for this application)
        const pastDate = detectIntentFromField(field) === LAST_WORKING_DAY_INTENT;
        const keyCandidates = (pastDate ? [field.label, LAST_WORKING_DAY_INTENT] : [
            field.name,
            field.id,
            field.label,
            typeof field.classification === 'string' ? field.classification : field.classification?.classification
        ]).filter(Boolean).map(s => String(s).toLowerCase().trim());

        const appKeys = pastDate ? [field.name, field.id, ...keyCandidates].filter(Boolean)
            .map(k => k.toLowerCase()).filter(k => !/^(?:availability(?:_date)?|notice_period)$/.test(k))
            : field.classification?.startsWith?.('eeo_') ? [field.label, field.id, field.name].filter(Boolean).map(k => k.toLowerCase())
            : keyCandidates;
        for (const key of appKeys) {
            if (appAnswersMap.has(key)) {
                const ans = appAnswersMap.get(key);
                mappedValue = ans.answer_value;
                source = `candidate_answers:${ans.question_key}`;
                status = 'mapped';
                break;
            }
        }

        // Only reuse explicitly opted-in self-identification on equivalent questions.
        // A race category is never the answer to a Hispanic/Latino yes-no question.
        const eeo = field.classification?.startsWith?.('eeo_');
        if (!mappedValue && eeo) {
            const label = (field.label || '').replace(/[?*:]\s*$/, '').trim();
            let key;
            if (field.classification === 'eeo_gender' && /^gender$/i.test(label)) key = 'gender';
            if (field.classification === 'eeo_veteran' && /^(?:protected )?veteran status$/i.test(label)) key = 'veteran_status';
            if (field.classification === 'eeo_race') {
                if (/^are you hispanic\s*(?:\/|or)\s*latino$/i.test(label)) key = 'hispanic_latino';
                if (/^(?:race|please identify your race)$/i.test(label)) key = 'race_ethnicity';
            }
            const answer = profile.selfIdentification?.[key];
            if (answer && (!field.options?.length || field.options.some(o => (o.label || o.text || o) === answer))) {
                mappedValue = answer;
                source = `profile:sensitive.${key}`;
                status = 'mapped';
            }
        }

        // 1. Direct verified identity mappings
        if (!mappedValue && !pastDate) {
            switch (field.classification) {
                case FIELD_CLASSIFICATIONS.FIRST_NAME:
                    if (profile.firstName) {
                        mappedValue = profile.firstName;
                        source = 'candidate_facts:name';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.LAST_NAME:
                    if (profile.lastName) {
                        mappedValue = profile.lastName;
                        source = 'candidate_facts:name';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.FULL_NAME:
                    if (profile.fullName) {
                        mappedValue = profile.fullName;
                        source = 'candidate_facts:name';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.EMAIL:
                    if (profile.email) {
                        mappedValue = profile.email;
                        source = 'candidate_facts:contact-email';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.PHONE:
                    if (profile.phone) {
                        mappedValue = profile.phone;
                        source = 'candidate_facts:contact-phone';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.LOCATION:
                    if (profile.location) {
                        mappedValue = profile.location;
                        source = 'candidate_facts:contact-location';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.COUNTRY:
                    if (profile.country) {
                        mappedValue = profile.country;
                        source = 'candidate_facts:contact-country';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.LINKEDIN:
                    if (profile.linkedin) {
                        mappedValue = profile.linkedin;
                        source = 'candidate_facts:link-linkedin';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.GITHUB:
                    if (profile.github) {
                        mappedValue = profile.github;
                        source = 'candidate_facts:link-github';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.PORTFOLIO:
                    if (profile.portfolio) {
                        mappedValue = profile.portfolio;
                        source = 'candidate_facts:link-portfolio';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.CURRENT_COMPANY:
                    if (profile.currentCompany) {
                        mappedValue = profile.currentCompany;
                        source = 'candidate_facts:experience';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.EDUCATION_SCHOOL:
                    if (profile.school) {
                        mappedValue = profile.school;
                        source = 'candidate_facts:education';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.EDUCATION_DEGREE:
                    if (profile.degree) {
                        mappedValue = profile.degree;
                        source = 'candidate_facts:education';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.GRADUATION_DATE:
                    if (profile.gradDate) {
                        mappedValue = profile.gradDate;
                        source = 'candidate_facts:education';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.COVER_LETTER:
                    if (field.type === 'file') status = 'pending_upload';
                    break;
                case FIELD_CLASSIFICATIONS.RESUME:
                    if (resumePath) {
                        mappedValue = resumePath;
                        source = 'resume_versions:verified_pdf';
                        status = 'mapped';
                    } else {
                        status = 'needs_user_input';
                        reason = 'Verified resume PDF path not supplied';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.TOTAL_EXPERIENCE: {
                    const labelLower = `${field.label || ''} ${field.name || ''}`.toLowerCase();
                    const isTotalExplicit = /\b(?:total|overall)\s+(?:work\s+)?experience\b/i.test(labelLower);
                    const isToolSpecific = !isTotalExplicit && /\bexperience\s+(?:with|in|using)\s+(?!a\b|an\b|the\b|similar\b|related\b|comparable\b|relevant\b|software\b|full[- ]?stack\b|backend\b|frontend\b|web\b|engineering\b|development\b)\w+/i.test(labelLower);
                    if (!isToolSpecific) {
                        if ((field.type || '').toLowerCase() === 'number') {
                            if (labelLower.includes('month') && profile.totalExperienceMonths !== null) {
                                mappedValue = String(profile.totalExperienceMonths);
                                source = 'candidate_facts:experience-months';
                            } else if (profile.totalExperienceYears !== null) {
                                mappedValue = String(profile.totalExperienceYears);
                                source = 'candidate_facts:experience-years';
                            } else if (profile.totalExperienceMonths !== null) {
                                mappedValue = String(Number((profile.totalExperienceMonths / 12).toFixed(2)));
                                source = 'candidate_facts:experience-years';
                            }
                        } else if (profile.totalExperienceMonths !== null) {
                            mappedValue = profile.totalExperienceMonths < 12
                                ? `${profile.totalExperienceMonths} months`
                                : `${profile.totalExperienceYears ?? Number((profile.totalExperienceMonths / 12).toFixed(1))} years`;
                            source = 'candidate_facts:experience-summary';
                        } else if (profile.totalExperienceYears !== null) {
                            mappedValue = `${profile.totalExperienceYears} years`;
                            source = 'candidate_facts:experience-summary';
                        }
                    }
                    break;
                }
                case FIELD_CLASSIFICATIONS.NOTICE_PERIOD: {
                    const labelLower = `${field.label || ''} ${field.name || ''}`.toLowerCase();
                    if ((field.type || '').toLowerCase() !== 'date' && !labelLower.includes('last working day')) {
                        if (profile.noticePeriodDays !== null) {
                            if ((field.type || '').toLowerCase() === 'number') {
                                mappedValue = String(profile.noticePeriodDays);
                            } else {
                                mappedValue = profile.noticePeriodDays === 0
                                    ? 'Immediately (0 days notice)'
                                    : `${profile.noticePeriodDays} days`;
                            }
                            source = 'candidate_facts:notice-period';
                        }
                    }
                    break;
                }
                case FIELD_CLASSIFICATIONS.PREFERRED_PRONOUNS:
                    if (profile.pronouns) {
                        mappedValue = profile.pronouns;
                        source = 'candidate_facts:preferred_pronouns';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.WORK_AUTHORIZATION: {
                    const labelLower = `${field.label || ''} ${field.name || ''}`.toLowerCase();
                    const mentionsForeign = FOREIGN_COUNTRY_REGEX.test(labelLower);
                    if (!mentionsForeign && (labelLower.includes('india') || profile.country === 'India' || labelLower.includes('where you are based')) && profile.workAuthIndia === true) {
                        mappedValue = 'Yes';
                        source = 'candidate_facts:work_authorization_india';
                    }
                    break;
                }
                case FIELD_CLASSIFICATIONS.VISA_SPONSORSHIP: {
                    const labelLower = `${field.label || ''} ${field.name || ''}`.toLowerCase();
                    const mentionsForeign = FOREIGN_COUNTRY_REGEX.test(labelLower);
                    if (!mentionsForeign && (labelLower.includes('india') || profile.country === 'India') && profile.requiresSponsorshipIndia === false) {
                        mappedValue = 'No';
                        source = 'candidate_facts:requires_sponsorship_india';
                    }
                    break;
                }
                case FIELD_CLASSIFICATIONS.RELOCATION: {
                    const labelLower = `${field.label || ''} ${field.name || ''}`.toLowerCase();
                    if (profile.openToRelocation === true) {
                        const mentionsForeign = /\b(?:us|u\.s\.|united states|uk|london|new york|san francisco|berlin|toronto|singapore|sydney)\b/i.test(labelLower);
                        if (!mentionsForeign) {
                            const mentionsHyd = labelLower.includes('hyderabad');
                            if (!mentionsHyd || profile.hyderabadRelocationConfirmed === true) {
                                mappedValue = 'Yes';
                                source = 'candidate_facts:open_to_relocation';
                            }
                        }
                    }
                    break;
                }
                case FIELD_CLASSIFICATIONS.CURRENT_CTC:
                    if (profile.currentCtcInr !== null || profile.currentCtcLpa !== null) {
                        const labelLower = `${field.label || ''} ${field.name || ''}`.toLowerCase();
                        mappedValue = (labelLower.includes('lpa') || labelLower.includes('lakh')) && profile.currentCtcLpa !== null
                            ? String(profile.currentCtcLpa)
                            : String(profile.currentCtcInr ?? profile.currentCtcLpa);
                        source = 'candidate_facts:current_ctc';
                    }
                    break;
                case FIELD_CLASSIFICATIONS.EXPECTED_CTC:
                case FIELD_CLASSIFICATIONS.SALARY: {
                    const labelLower = `${field.label || ''} ${field.name || ''}`.toLowerCase();
                    const isCurrentQuery = /\b(?:current|present|last\s*drawn|existing)\b/i.test(labelLower);
                    const isForeignCurrency = FOREIGN_CURRENCY_REGEX.test(labelLower) && !INDIAN_CURRENCY_REGEX.test(labelLower);
                    if (!isCurrentQuery && !isForeignCurrency) {
                        // Respect explicit unconfirmed answer_bank row if db is present
                        let bankBlocks = false;
                        if (db) {
                            const bankAns = getAnswerForIntent(db, CANONICAL_INTENTS.EXPECTED_CTC, { applicationId });
                            if (bankAns && bankAns.sensitive && !bankAns.confirmed_by_user) {
                                bankBlocks = true;
                            }
                        }
                        if (!bankBlocks && (profile.expectedCtcInr !== null || profile.expectedCtcLpa !== null)) {
                            if (labelLower.includes('lpa') || labelLower.includes('lakh')) {
                                mappedValue = profile.expectedCtcLpa !== null ? `${profile.expectedCtcLpa} LPA` : String(profile.expectedCtcInr);
                                if ((field.type || '').toLowerCase() === 'number' && profile.expectedCtcLpa !== null) {
                                    mappedValue = String(profile.expectedCtcLpa);
                                }
                            } else {
                                mappedValue = String(profile.expectedCtcInr ?? profile.expectedCtcLpa);
                            }
                            source = 'candidate_facts:expected_ctc';
                        }
                    }
                    break;
                }
                default:
                    break;
            }

            if (mappedValue && status !== 'needs_user_input') {
                const lowerVal = String(mappedValue).toLowerCase().trim();
                const isPlaceholder = lowerVal === 'candidate' ||
                                      lowerVal === 'candidate name' ||
                                      lowerVal === 'alex doe' ||
                                      lowerVal === 'jane smith' ||
                                      lowerVal.endsWith('@example.com') ||
                                      lowerVal === '+1-555-0100' ||
                                      lowerVal === '+1-555-0123';
                if (isPlaceholder) {
                    mappedValue = null;
                    source = null;
                    status = 'unmapped';
                    reason = 'Placeholder identity value strictly rejected for live application';
                } else if (!status || status === 'unmapped') {
                    status = 'mapped';
                }
            }
        }

        if (!mappedValue && detectIntentFromField(field) === LAST_WORKING_DAY_INTENT && profile.lastWorkingDay) {
            mappedValue = profile.lastWorkingDay;
            source = 'candidate_facts:last_working_day';
            status = 'mapped';
        }

        // 2. Check candidate_answers for confirmed global custom or sensitive answers
        if (!mappedValue && !eeo && field.classification !== FIELD_CLASSIFICATIONS.COVER_LETTER) {
            for (const key of keyCandidates) {
                if (globalAnswersMap.has(key)) {
                    const ans = globalAnswersMap.get(key);
                    mappedValue = ans.answer_value;
                    source = `candidate_answers:${ans.question_key}`;
                    status = 'mapped';
                    break;
                }
            }
            if (!mappedValue && !pastDate && field.label) {
                const sig = normalizeQuestionSignature(field.label);
                if (sig && globalSignatureMap.has(sig)) {
                    const ans = globalSignatureMap.get(sig);
                    mappedValue = ans.answer_value;
                    source = `candidate_answers:${ans.question_key}`;
                    status = 'mapped';
                }
            }
        }

        // 2.5. Check answer_bank for canonical intents if db is available
        if (!mappedValue && db && !pastDate && !eeo && field.type !== 'ashby-yesno' &&
            field.classification !== FIELD_CLASSIFICATIONS.COVER_LETTER) {
            const detectedIntent = detectIntentFromField(field);
            // A generic paragraph cannot establish a date, country-specific legal
            // eligibility, relocation consent, or permission to reuse a cover letter.
            if (detectedIntent && ![CANONICAL_INTENTS.WORK_AUTH, CANONICAL_INTENTS.RELOCATE,
                CANONICAL_INTENTS.NOTICE_PERIOD, CANONICAL_INTENTS.AVAILABILITY_DATE,
                CANONICAL_INTENTS.COVER_LETTER].includes(detectedIntent)) {
                const ans = getAnswerForIntent(db, detectedIntent, {
                    maxLength: field.maxLength || null,
                    applicationId
                });
                if (ans) {
                    const staleImmediate = profile.noticePeriodDays > 0 &&
                        /\b(?:immediate(?:ly)?(?: available| joiner)?|(?:zero|0) days? notice)\b/i.test(ans.content);
                    if (!ans.confirmed_by_user || !ans.content?.trim() || staleImmediate) {
                        status = 'needs_user_input';
                        reason = `Sensitive or conflicting answer for "${detectedIntent}" requires user confirmation`;
                    } else {
                        mappedValue = ans.content;
                        source = ans.source;
                        status = 'mapped';
                    }
                }
            }
        }

        // 2.7. Semantic Compatibility Validation (Prevent cross-domain answer pollution)
        if (mappedValue) {
            const compat = validateSemanticCompatibility(field, mappedValue, source);
            if (!compat.valid) {
                mappedValue = null;
                status = 'needs_user_input';
                reason = compat.reason;
            }
        }

        // 3. Sensitive / Legal check: never auto-fill unconfirmed sensitive fields
        if ((field.isSensitive || (reason && reason.includes('Sensitive'))) && status !== 'mapped') {
            status = 'needs_user_input';
            if (!reason) {
                reason = 'Sensitive question (work authorization, legal attestation, or salary) requires explicit human confirmation';
            }
            sensitiveFieldsNeedingConfirmation.push({
                field,
                reason
            });
        }

        // 4. Handle required but unmapped fields
        if (status === 'unmapped' || (status === 'needs_user_input' && field.required && !field.isSensitive)) {
            if (field.required) {
                status = 'needs_user_input';
                reason = `Required field "${field.label || field.name}" has no verified candidate answer`;
                unknownRequiredFields.push({
                    field,
                    reason
                });
            } else {
                status = 'unmapped_optional';
                reason = 'Optional field without candidate answer remains blank';
            }
        }

        mappings.push({
            ...field,
            mappedValue,
            source,
            status,
            reason
        });
    }

    const canAutoProceed = (unknownRequiredFields.length === 0 && sensitiveFieldsNeedingConfirmation.length === 0);

    return {
        mappings,
        canAutoProceed,
        unknownRequiredFields,
        sensitiveFieldsNeedingConfirmation,
        mappedCount: mappings.filter(m => m.status === 'mapped').length,
        unmappedOptionalCount: mappings.filter(m => m.status === 'unmapped_optional').length
    };
}

/**
 * Validates a user input value against a field's type and constraints.
 */
export function validateAnswerInput(field = {}, value) {
    if (value === undefined || value === null) {
        return { valid: false, error: 'Value is required' };
    }
    const str = String(value).trim();
    if (str.length === 0) {
        return { valid: false, error: 'Value cannot be empty' };
    }

    const type = (field.type || '').toLowerCase();

    // Select or Radio validation against options if available
    if (type === 'select' || type === 'radio') {
        const options = field.options || [];
        if (options.length > 0) {
            const match = options.find(opt => {
                const optVal = typeof opt === 'string' ? opt : (opt.value || opt.label || '');
                const optLbl = typeof opt === 'object' && opt.label ? opt.label : '';
                return optVal.toLowerCase() === str.toLowerCase() || (optLbl && optLbl.toLowerCase() === str.toLowerCase());
            });
            if (!match) {
                const validChoices = options.map(o => typeof o === 'string' ? o : (o.label || o.value)).join(', ');
                return {
                    valid: false,
                    error: `Value "${str}" does not match available options: [${validChoices}]`
                };
            }
            return {
                valid: true,
                normalizedValue: typeof match === 'string' ? match : (match.value || match.label)
            };
        }
    }

    // Boolean or Checkbox validation
    if (type === 'checkbox' || type === 'boolean') {
        const lower = str.toLowerCase();
        if (['true', 'yes', '1', 'y'].includes(lower)) {
            return { valid: true, normalizedValue: 'Yes' };
        }
        if (['false', 'no', '0', 'n'].includes(lower)) {
            return { valid: true, normalizedValue: 'No' };
        }
        return { valid: false, error: `Invalid boolean value: "${str}". Expected yes/no or true/false.` };
    }

    // Number validation
    if (type === 'number') {
        const num = Number(str);
        if (isNaN(num)) {
            return { valid: false, error: `Invalid number: "${str}"` };
        }
        return { valid: true, normalizedValue: str };
    }

    return { valid: true, normalizedValue: str };
}

/**
 * Persists a candidate answer with user confirmation provenance,
 * updates the application execution checkpoint, and logs an audit event.
 */
export function recordUserAnswer({
    applicationId = null,
    questionKey,
    questionText,
    answerValue,
    field = null,
    source = 'user_cli',
    confirmedByUser = true,
    isGlobal = false
}) {
    if (!questionKey) {
        throw new Error('questionKey is required to record user answer');
    }

    // If field object is passed, validate input
    if (field) {
        const validation = validateAnswerInput(field, answerValue);
        if (!validation.valid) {
            throw new Error(`Validation failed for "${questionKey}": ${validation.error}`);
        }
        answerValue = validation.normalizedValue;
    }

    const STRICTLY_PER_APP_PATTERN = /\b(?:employer[_\s]+application[_\s]+url|how did you hear|referral|referred by|why\s+(?:this\s+)?company|why\s+us|why\s+join|previously\s+(?:worked|employed)|prior\s+employment|consent|attest|certify|acknowledge|gender|race|ethnicity|veteran|disability)\b/i;
    const combinedQuestionText = `${questionKey} ${questionText || ''}`;
    const isPerAppOnly = STRICTLY_PER_APP_PATTERN.test(combinedQuestionText);

    if (isPerAppOnly && !applicationId) {
        throw new Error(`Per-application question "${questionKey}" requires an applicationId and cannot be saved globally.`);
    }

    const blockedFromGlobal = isGlobal && isPerAppOnly;

    const isStandardGlobalKey = !blockedFromGlobal && (isGlobal || [
        'work_authorization_india',
        'work_authorization_us',
        'contact-email',
        'contact-phone',
        'contact-location'
    ].includes(questionKey.toLowerCase()));

    const effectiveKey = (!isStandardGlobalKey && applicationId)
        ? `app:${applicationId}:${questionKey}`
        : questionKey;

    const answerId = `ans_${effectiveKey.replace(/[^a-zA-Z0-9_-]/g, '_')}`;
    const confirmedAt = new Date().toISOString();

    upsertCandidateAnswer({
        id: answerId,
        question_key: effectiveKey,
        question_text: questionText || questionKey,
        answer_value: String(answerValue),
        context: applicationId ? `application:${applicationId}` : 'global',
        source,
        confidence: 1.0,
        confirmed_by_user: confirmedByUser ? 1 : 0,
        confirmed_at: confirmedAt
    });

    // If an application ID is provided, update its checkpoint in execution_metadata_json and log event
    if (applicationId) {
        const app = getApplication(applicationId);
        if (app) {
            let metadata = {};
            if (app.execution_metadata_json) {
                try {
                    metadata = typeof app.execution_metadata_json === 'string'
                        ? JSON.parse(app.execution_metadata_json)
                        : app.execution_metadata_json;
                } catch {
                    metadata = {};
                }
            }

            // Update pendingQuestions if present
            if (Array.isArray(metadata.pendingQuestions)) {
                metadata.pendingQuestions = metadata.pendingQuestions.map(q => {
                    const qKey = (q.key || '').toLowerCase();
                    const qLbl = (q.label || '').toLowerCase();
                    const targetKey = questionKey.toLowerCase();
                    if (qKey === targetKey || qLbl === targetKey) {
                        return { ...q, status: 'answered', answerValue: String(answerValue) };
                    }
                    return q;
                });
            }

            metadata.lastCheckpointAt = confirmedAt;

            updateApplicationExecution(applicationId, {
                execution_metadata_json: metadata,
                last_active_at: confirmedAt
            });

            logApplicationEvent({
                application_id: applicationId,
                previous_state: app.state,
                new_state: app.state,
                actor: 'user',
                event_type: 'candidate_answer_provided',
                message: `User provided confirmed answer for question: ${questionKey}`,
                payload_json: { questionKey, answerValue: String(answerValue) }
            });
        }
    }

    return {
        success: true,
        answerId,
        questionKey,
        answerValue: String(answerValue),
        confirmedAt
    };
}
