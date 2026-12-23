/**
 * discovery/adapters/hirist-adapter.mjs — Hirist Discovery Adapter & Liveness Probe
 *
 * Implements Deliverable 5 Phase 4 (D2):
 *   - Probes and checks Hirist API / public feed status
 *   - Documents live/dead status and Cloudflare/auth gates
 *   - Auto-quarantines per Rule R20 if endpoint is dead or repeatedly unreachable
 *   - Normalizes valid tech listings to standardized career-ops contract
 */

import { createNormalizedJob, fetchWithRetry, detectRemoteType } from './base.mjs';
import { sourceQuarantine } from '../source-quarantine.mjs';

export const HIRIST_BASE_URL = 'https://www.hirist.com';
// Public GET endpoint observed on the backend-development category page.
export const HIRIST_SEARCH_ENDPOINT = 'https://gladiator.hirist.com/job/category/';

export class HiristAdapter {
    constructor({ fetchFn = fetch, quarantine = sourceQuarantine } = {}) {
        this.quarantine = quarantine;
        this.fetchFn = fetchFn;
        this.provider = 'hirist';
    }

    /**
     * Parses Hirist response into normalized career-ops jobs.
     */
    parseResponse(rawData) {
        if (!rawData) return [];

        let data = rawData;
        if (typeof rawData === 'string') {
            try {
                data = JSON.parse(rawData);
            } catch {
                return [];
            }
        }

        const items = data.jobs || data.data || data.results || (Array.isArray(data) ? data : []);
        const normalized = [];

        for (const item of items) {
            if (!item || typeof item !== 'object') continue;

            const title = item.title || item.jobTitle || item.designation;
            if (!title) continue;

            const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
            const jobUrl = item.url || item.jobUrl || (item.id ? `${HIRIST_BASE_URL}/j/${slug}-${item.id}` : null);
            if (!jobUrl) continue;

            const companyName = item.companyData?.companyName || item.company || item.companyName || 'Confidential Tech Employer';
            const rawLocation = item.locations || item.location || item.city;
            const location = Array.isArray(rawLocation) ? rawLocation.map(entry => typeof entry === 'string' ? entry : entry.name).filter(Boolean).join(', ') : (rawLocation || 'India');
            const minimum = item.min != null ? Number(item.min) : NaN;
            const maximum = item.max != null ? Number(item.max) : NaN;
            const fullDescription = item.description || item.jobDescription || item.introText || '';
            const description = [fullDescription,
                Number.isFinite(minimum) && Number.isFinite(maximum) ? `Experience: ${minimum}-${maximum} years.` : '',
                ...(!fullDescription ? (item.tags || []).filter(tag => tag.name).map(tag => `${tag.isMandatory === false ? 'Preferred' : 'Required'}: ${tag.name}`) : [])
            ].filter(Boolean).join('\n');
            const remoteType = detectRemoteType(title, location, [true,1,'1'].includes(item.workFromHome) ? 'remote' : '');

            try {
                const job = createNormalizedJob({
                    company_name: companyName,
                    title,
                    location,
                    remote_type: remoteType,
                    applicant_eligibility: 'Open to India',
                    employment_type: 'full-time',
                    job_url: jobUrl,
                    description,
                    source: 'hirist',
                    source_job_id: item.id ? `hirist_${item.id}` : null,
                    raw: item
                });
                normalized.push(job);
            } catch {
                // Ignore single job normalization error
            }
        }

        return normalized;
    }

    /**
     * Probes Hirist endpoint liveness and fetches jobs.
     * Records health and enforces Rule R20 quarantine.
     */
    async fetchJobs({ query = 'Full Stack Developer', categoryId = null, categoryIds = null, maxPages = 2, maxExperienceYears = null, fetchDetails = false, maxDetailJobs = 6 } = {}) {
        if (this.quarantine.isSourceQuarantined('hirist')) {
            const status = this.quarantine.getSourceQuarantineStatus('hirist');
            return {
                jobs: [],
                quarantined: true,
                quarantineReason: status.quarantineReason,
                endpointStatus: 'quarantined'
            };
        }

        try {
            const jobs = []; let fetchedCount = 0;
            const pages = Math.max(1, Math.min(3, Number(maxPages) || 1));
            // IDs observed on the public backend, frontend and full-stack pages.
            const selectedCategory = categoryId ?? (/frontend|react/i.test(query) ? 2 : /full.?stack|mern/i.test(query) ? 16 : 1);
            const categories = [...new Set(categoryIds || [selectedCategory])].filter(id => Number.isInteger(Number(id)) && Number(id) > 0).slice(0,3);
            if (!categories.length) throw new Error('No valid Hirist category selected');
            for (const category of categories) {
            for (let page = 0; page < pages; page++) {
                const url = new URL(HIRIST_SEARCH_ENDPOINT);
                url.search = new URLSearchParams({page:String(page),industry:'',categoryId:String(category),size:'20'}).toString();
                const res = await fetchWithRetry(url.href, {method:'GET',headers:{Accept:'application/json'}}, {fetchFn:this.fetchFn,retries:1,timeoutMs:8000});
                const data = await res.json();
                if (!Array.isArray(data.data) && !Array.isArray(data.jobs)) throw new Error('Malformed Hirist public category response');
                const items = data.data || data.jobs; fetchedCount += items.length;
                const filtered = maxExperienceYears === null ? items : items.filter(item => item.min != null && Number(item.min) <= maxExperienceYears);
                jobs.push(...this.parseResponse({jobs:filtered}));
                if (!data.hasMore || !items.length) break;
            }
            }
            let unique = [...new Map(jobs.map(job => [job.job_url, job])).values()];
            const duplicates = jobs.length - unique.length;
            if (fetchDetails) {
                const hydrated = [];
                for (const job of unique.slice(0, Math.max(1, Math.min(10, Number(maxDetailJobs) || 6)))) {
                    const summary = JSON.parse(job.raw_json || '{}');
                    const url = new URL('https://gladiator.hirist.com/job/detail');
                    url.searchParams.set('jobcode', String(summary.id));
                    const response = await fetchWithRetry(url.href, {method:'GET',headers:{Accept:'application/json'}}, {fetchFn:this.fetchFn,retries:1,timeoutMs:8000});
                    const detail = (await response.json()).data;
                    if (!detail || String(detail.id) !== String(summary.id)) throw new Error('Hirist detail ID mismatch');
                    if (detail.hasExpired || detail.permanentlyRemoved || detail.active === false) continue;
                    if (typeof detail.introText !== 'string' || !detail.introText.trim()) throw new Error('Hirist full job description is unavailable');
                    const parsed = this.parseResponse({data:[{...summary,...detail,url:job.job_url,description:detail.introText}]});
                    if (!parsed.length) throw new Error('Hirist full detail normalization failed');
                    hydrated.push(parsed[0]);
                }
                unique = hydrated;
            }

            this.quarantine.recordSourceRun('hirist', { jobsFound: unique.length });
            return {
                jobs: unique,
                fetchedCount,
                normalizedCount: unique.length,
                duplicateInSourceCount: duplicates,
                quarantined: false,
                endpointStatus: 'live'
            };
        } catch (err) {
            // Document error and record zero run for R20
            const errorMsg = err.message || 'Unknown network error';
            this.quarantine.recordSourceRun('hirist', { jobsFound: 0, error: err });
            const isNowQuarantined = this.quarantine.isSourceQuarantined('hirist');

            return {
                jobs: [],
                quarantined: isNowQuarantined,
                quarantineReason: isNowQuarantined ? this.quarantine.getSourceQuarantineStatus('hirist').quarantineReason : null,
                endpointStatus: 'dead_or_blocked',
                error: errorMsg
            };
        }
    }
}

export function fetchHiristJobs(options = {}) {
    const adapter = new HiristAdapter(options);
    return adapter.fetchJobs(options);
}
