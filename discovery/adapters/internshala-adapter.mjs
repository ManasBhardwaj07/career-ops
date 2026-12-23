/**
 * discovery/adapters/internshala-adapter.mjs — Internshala Discovery Adapter
 *
 * Implements Deliverable 5 Phase 4 (D1):
 *   - Connects Internshala public/entry-level tech job & internship listings
 *   - Normalizes to standardized career-ops job schema (createNormalizedJob)
 *   - Handles both JSON API feeds and HTML/structured dictionary responses
 *   - Enforces Rule R20 quarantine integration
 */

import { createNormalizedJob, fetchWithRetry, detectRemoteType } from './base.mjs';
import { stripHtmlTags } from '../crawler/html.mjs';
import { parseJobPostingsFromJsonLd } from '../crawler/jsonld.mjs';
import { decodeHtmlEntities } from './hackernews.mjs';
import { sourceQuarantine } from '../source-quarantine.mjs';

export const INTERNSHALA_BASE_URL = 'https://internshala.com';
export const INTERNSHALA_API_ENDPOINT = INTERNSHALA_BASE_URL + '/jobs/web-development-jobs/';
const searches = [INTERNSHALA_API_ENDPOINT, INTERNSHALA_BASE_URL + '/internships/web-development-internship/'];
const clean = html => decodeHtmlEntities(stripHtmlTags(html)).replace(/\s+/g, ' ').trim();

function checkPage(html) {
    if (/cf-chl-|<title[^>]*>\s*(?:just a moment|access denied|security check)|verify (?:that )?you are human|checking your browser|<iframe[^>]+challenges\.cloudflare\.com/i.test(html)) {
        throw new Error('BLOCKED_BY_CHALLENGE');
    }
    if (/<title[^>]*>\s*(?:log ?in|sign in)\b/i.test(html)) throw new Error('AUTHENTICATION_REQUIRED');
}

// Bind every field to its card. Never follow arbitrary links from descriptions.
export function parseInternshalaCards(html) {
    checkPage(html);
    const cards = new Map();
    const blocks = html.split(/<div\b(?=[^>]*\bid=["']individual_internship_\d+["'])/i).slice(1);
    for (const block of blocks) {
        const header = block.slice(0, block.indexOf('>'));
        const id = header.match(/\bid=["']individual_internship_(\d+)["']/i)?.[1];
        const href = header.match(/\bdata-href=["']([^"']+)["']/i)?.[1];
        if (!id || !/^\/(?:job|internship)\/detail\/[a-z0-9_-]+\/?$/i.test(href)) continue;
        const title = clean(block.match(/class=["']job-title-href["'][^>]*>([\s\S]*?)<\/a>/i)?.[1]);
        const company = clean(block.match(/class=["']company-name["'][^>]*>([\s\S]*?)<\/p>/i)?.[1]);
        if (!title || !company) continue;
        const location = clean(block.match(/class=["'][^"']*\blocations\b[^"']*["'][^>]*>([\s\S]*?)<\/(?:p|div)>/i)?.[1]);
        const compensation = clean(block.match(/<span class=["'](?:mobile|stipend)["']>([\s\S]*?)<\/span>/i)?.[1]);
        const experience = clean(block.match(/ic-16-briefcase[^>]*><\/i>\s*<span[^>]*>([^<]+)/i)?.[1]);
        cards.set(id, { id, title, company, location, compensation, experience,
            url: INTERNSHALA_BASE_URL + href, internship: href.startsWith('/internship/') });
    }
    if (!cards.size && !/no (?:matching )?(?:jobs|internships) found/i.test(html)) {
        throw new Error('Unrecognized Internshala search page');
    }
    return [...cards.values()];
}

function fromDetail(card, html) {
    checkPage(html);
    const canonical = html.match(/<link\b[^>]*rel=["']canonical["'][^>]*href=["']([^"']+)/i)?.[1];
    const id = html.match(/\bid=["']individual_internship_(\d+)["']/i)?.[1];
    const postings = parseJobPostingsFromJsonLd(html, card.url);
    const [job] = postings;
    if (canonical !== card.url || id !== card.id || postings.length !== 1 ||
        !clean(job.description) || clean(job.hiring_organization) !== card.company) {
        throw new Error('Unverified Internshala detail for ' + card.id);
    }
    if (job.valid_through && !(Date.parse(job.valid_through) >= Date.now())) return null;
    const experience = card.experience.replace(/year\(s\)/i, card.experience.startsWith('1 ') ? 'year' : 'years');
    const description = [experience && 'Experience: ' + experience + '.',
        card.compensation && 'Compensation: ' + card.compensation, clean(job.description)]
        .filter(Boolean).join('\n\n');
    const country = job.raw_node.applicantLocationRequirements;
    const eligibility = country?.['@type'] === 'Country' && /^(?:IN|India)$/i.test(country.name)
        ? 'Open to India' : job.applicant_eligibility;
    return createNormalizedJob({
        title: job.title, company_name: card.company, job_url: card.url, source: 'internshala',
        source_job_id: 'internshala_' + card.id, location: card.location || job.location,
        applicant_eligibility: eligibility,
        remote_type: detectRemoteType(card.title, '', card.location) || job.remote_type,
        employment_type: card.internship ? 'internship' : job.employment_type,
        description, published_at: job.date_posted, raw: { ...card, validThrough: job.valid_through }
    });
}

export class InternshalaAdapter {
    constructor({ fetchFn = fetch, quarantine = sourceQuarantine } = {}) {
        this.quarantine = quarantine;
        this.fetchFn = fetchFn;
        this.provider = 'internshala';
    }

    /**
     * Parses an Internshala response into normalized career-ops jobs.
     * @param {object|string} rawData - Response JSON or string
     * @returns {Array<object>} Normalized jobs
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

        const normalizedJobs = [];

        // Internshala search API commonly returns { internships_meta: { ... } } or { jobs_meta: { ... } }
        const items = data.internships_meta || data.jobs_meta || data.jobs || data.data || (Array.isArray(data) ? data : []);

        const jobEntries = Array.isArray(items) ? items : Object.values(items);

        for (const entry of jobEntries) {
            if (!entry || typeof entry !== 'object') continue;

            const title = entry.title || entry.profile_name || entry.designation;
            if (!title) continue;

            const relativeUrl = entry.url || entry.job_url || entry.detail_url || '';
            const jobUrl = relativeUrl.startsWith('http')
                ? relativeUrl
                : `${INTERNSHALA_BASE_URL}${relativeUrl.startsWith('/') ? '' : '/'}${relativeUrl}`;

            const companyName = entry.company_name || entry.company || entry.employer_name || 'Confidential';

            // Location handling
            let location = 'India';
            if (Array.isArray(entry.location_names) && entry.location_names.length > 0) {
                location = entry.location_names.join(', ');
            } else if (entry.location) {
                location = String(entry.location);
            }

            // Remote / WFH detection
            let remoteType = 'onsite';
            if (entry.is_work_from_home || entry.work_from_home || entry.is_remote) {
                remoteType = 'remote';
            } else {
                remoteType = detectRemoteType(title, location);
            }

            const stipend = entry.stipend?.salary || entry.salary || entry.stipend_text || '';
            const description = [
                entry.job_description || entry.description || '',
                stipend ? `Compensation: ${stipend}` : '',
                entry.skills ? `Skills required: ${Array.isArray(entry.skills) ? entry.skills.join(', ') : entry.skills}` : ''
            ].filter(Boolean).join('\n\n');

            const sourceJobId = entry.id ? `internshala_${entry.id}` : null;

            try {
                const job = createNormalizedJob({
                    company_id: null,
                    company_name: companyName,
                    title,
                    location,
                    remote_type: remoteType,
                    applicant_eligibility: 'Open to India',
                    employment_type: entry.is_internship !== false ? 'internship' : 'full-time',
                    job_url: jobUrl,
                    description,
                    source: 'internshala',
                    source_job_id: sourceJobId,
                    raw: entry
                });
                normalizedJobs.push(job);
            } catch {
                // Ignore single job normalization error
            }
        }

        return normalizedJobs;
    }

    /**
     * Fetches and normalizes Internshala listings.
     */
    async fetchJobs({ timeoutMs = 10000, maxDetailJobs = 4 } = {}) {
        if (this.quarantine.isSourceQuarantined('internshala')) {
            const status = this.quarantine.getSourceQuarantineStatus('internshala');
            return {
                jobs: [],
                quarantined: true,
                quarantineReason: status.quarantineReason
            };
        }

        try {
            const get = async url => {
                const res = await fetchWithRetry(url, { redirect: 'manual' }, { fetchFn: this.fetchFn, retries: 0, timeoutMs });
                if (res.redirected || (res.url && res.url !== url)) throw new Error('Unexpected portal redirect');
                return res.text();
            };
            const groups = [];
            for (const url of searches) groups.push(parseInternshalaCards(await get(url)));
            const jobs = [];
            const limit = Math.min(4, Math.max(0, Math.trunc(maxDetailJobs)));
            // Spend the bounded detail budget on relevant, entry-level roles first.
            // These are discovery hints only. The matching gates still apply.
            const target = /full.?stack|front.?end|back.?end|react|node\.?js|mern|software engineer/i;
            const priority = card => Number(target.test(card.title)) + Number(/no experience/i.test(card.experience));
            const candidates = groups.map(cards => cards.filter(card =>
                (target.test(card.title) || /developer|web development/i.test(card.title)) &&
                !/\b(?:senior|lead|principal|staff|manager|analytics)\b/i.test(card.title) &&
                !/^(?:[2-9]|\d{2,})\b/.test(card.experience))
                .sort((a, b) => priority(b) - priority(a)));
            const selected = new Map();
            for (let i = 0; i < limit; i++) {
                for (const group of candidates) if (group[i]) selected.set(group[i].id, group[i]);
            }
            for (const card of [...selected.values()].slice(0, limit)) {
                const job = fromDetail(card, await get(card.url));
                if (job) jobs.push(job);
            }

            this.quarantine.recordSourceRun('internshala', { jobsFound: jobs.length });
            return { jobs, fetchedCount: groups.flat().length, quarantined: false };
        } catch (err) {
            const status = /HTTP (403|429)/.test(err.message) ? 'BLOCKED_BY_WAF'
                : /HTTP 401|AUTHENTICATION_REQUIRED/.test(err.message) ? 'AUTHENTICATION_REQUIRED'
                : err.message === 'BLOCKED_BY_CHALLENGE' ? err.message : 'ERROR';
            if (status !== 'AUTHENTICATION_REQUIRED') this.quarantine.recordSourceRun('internshala', { jobsFound: 0, error: err });
            return { jobs: [], status, error: err.message, quarantineRecorded: true,
                quarantined: this.quarantine.isSourceQuarantined('internshala') };
        }
    }
}

export function fetchInternshalaJobs(options = {}) {
    const adapter = new InternshalaAdapter(options);
    return adapter.fetchJobs(options);
}
