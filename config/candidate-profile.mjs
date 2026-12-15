import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';

export function loadCandidateProfiles() {
    return ['config/autofill-profile.yml', 'config/profile.yml'].flatMap(file => {
        try {
            const profile = yaml.load(readFileSync(resolve(file), 'utf8'));
            return profile && typeof profile === 'object' ? [profile] : [];
        } catch {
            return [];
        }
    });
}

export function profileValue(field) {
    if (field && typeof field === 'object') {
        return field.verified === false || field.verified === 0 ? null : field.value;
    }
    return field;
}

export function isVerifiedFact(fact) {
    return fact.verified === true || fact.verified === 1;
}

function nonnegativeNumber(field) {
    const value = profileValue(field);
    if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
    if (typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value.trim())) return Number(value);
    return null;
}

export function candidateThresholds(facts = [], profiles = loadCandidateProfiles()) {
    const verified = facts.filter(isVerifiedFact);
    function numericFact(category, identifiers, multiplier = 1) {
        for (const identifier of identifiers) {
            const fact = verified.find(f => f.category === category && f.identifier === identifier);
            const value = nonnegativeNumber(fact?.value);
            if (value !== null) return { value: value * multiplier, evidence: fact.id ? [fact.id] : [] };
        }
        return { value: null, evidence: [] };
    }

    let experience = numericFact('experience', ['total_experience_months', 'total_months']);
    if (experience.value === null) {
        experience = numericFact('experience', ['total_experience_years', 'total_years'], 12);
    }
    let compensation = numericFact('compensation', ['minimum_ctc_lpa', 'minimum_salary_lpa']);
    if (compensation.value === null) {
        compensation = numericFact('compensation', ['minimum_salary_floor_inr', 'minimum_salary_inr'], 1 / 100000);
    }

    for (const profile of profiles) {
        if (experience.value === null) {
            const months = nonnegativeNumber(profile.experience?.total_experience_months);
            const years = nonnegativeNumber(profile.experience?.total_experience_years);
            experience.value = months ?? (years === null ? null : years * 12);
        }
        if (compensation.value === null) {
            compensation.value = nonnegativeNumber(profile.compensation?.minimum_ctc_lpa);
            const floor = profileValue(profile.compensation?.minimum);
            if (compensation.value === null && typeof floor === 'string') {
                const lpa = floor.trim().match(/^(\d+(?:\.\d+)?)\s*(?:LPA|lakhs?)$/i);
                if (lpa) compensation.value = Number(lpa[1]);
            }
        }
    }
    return { experience, compensation };
}
