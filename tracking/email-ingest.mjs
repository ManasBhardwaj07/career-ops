/**
 * tracking/email-ingest.mjs — Recruiter Inbound Email Outcome Ingest & Classifier
 *
 * Implements Deliverable 5 Phase 5 (T1-T3):
 *   - Parses inbound recruiter communication (rejection, screening, assessment, interview, offer)
 *   - Maps to 8 canonical recruitment outcomes in templates/states.yml:
 *       APPLIED, RESPONDED, INTERVIEW, OFFER, REJECTED, WITHDRAWN, DISCARDED, SKIP
 *   - Matches email to target application via company name, job title, and ref code
 *   - Enforces user confirmation gate before mutating canonical recruitment outcomes
 *   - Integrates status-sync stage with recurring runner
 */

import crypto from 'node:crypto';
import tls from 'node:tls';
import { existsSync, readdirSync, readFileSync, renameSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, getDb } from '../db/db.mjs';

export const CANONICAL_OUTCOMES = Object.freeze({
    APPLIED: 'applied',
    RESPONDED: 'responded',
    INTERVIEW: 'interview',
    OFFER: 'offer',
    REJECTED: 'rejected',
    WITHDRAWN: 'withdrawn',
    DISCARDED: 'discarded',
    SKIP: 'skip'
});

/**
 * Heuristic pattern dictionary for recruiter email classification
 */
const OUTCOME_PATTERNS = [
    {
        outcome: CANONICAL_OUTCOMES.OFFER,
        confidence: 0.95,
        regexes: [
            /\b(?:offer of employment|formal offer|pleased to offer you|congratulations on your offer|offer letter)\b/i,
            /\b(?:compensation package|employment agreement|joining bonus|welcome to the team)\b/i
        ]
    },
    {
        outcome: CANONICAL_OUTCOMES.INTERVIEW,
        confidence: 0.90,
        regexes: [
            /\b(?:invitation to interview|schedule an interview|interview invitation|phone screen|technical screen)\b/i,
            /\b(?:coding assessment|hackerank test|codility|take-home assignment|online assessment link)\b/i,
            /\b(?:hiring manager interview|next round of interviews|next steps in the interview process)\b/i,
            /\b(?:calendar invite|choose a time for a chat|book a time on my calendar)\b/i
        ]
    },
    {
        outcome: CANONICAL_OUTCOMES.REJECTED,
        confidence: 0.95,
        regexes: [
            /\b(?:unfortunately|regret to inform|decided to move forward with other candidates|pursue other candidates)\b/i,
            /\b(?:not moving forward|unable to offer you an interview|not selected for this role)\b/i,
            /\b(?:impressed with your background.*however|position has been filled|application will not be progressed)\b/i,
            /\b(?:wish you the best in your job search|keep your resume on file for future)\b/i
        ]
    },
    {
        outcome: CANONICAL_OUTCOMES.WITHDRAWN,
        confidence: 0.90,
        regexes: [
            /\b(?:confirmed your withdrawal|application has been withdrawn|withdrawn your application)\b/i
        ]
    },
    {
        outcome: CANONICAL_OUTCOMES.RESPONDED,
        confidence: 0.80,
        regexes: [
            /\b(?:received your application|thank you for applying|confirming receipt of your application)\b/i,
            /\b(?:application is currently under review|our talent team is reviewing)\b/i
        ]
    }
];

/**
 * Extracts company name hint from email headers and body.
 */
export function extractCompanyHint(from = '', subject = '', body = '') {
    // 1. Check sender domain (e.g. recruiter@swiggy.in -> Swiggy, hr@cred.club -> CRED)
    const domainMatch = from.match(/@(?:[a-z0-9-]+\.)*([a-z0-9-]+)\.[a-z]{2,}\b/i);
    if (domainMatch) {
        const domainSlug = domainMatch[1].toLowerCase();
        // Skip generic mail providers and ATS aggregators
        const skipDomains = ['gmail', 'yahoo', 'outlook', 'hotmail', 'greenhouse', 'lever', 'ashbyhq', 'smartrecruiters', 'workday'];
        if (!skipDomains.includes(domainSlug)) {
            if (domainSlug.length <= 4) {
                return domainSlug.toUpperCase();
            }
            return domainSlug.charAt(0).toUpperCase() + domainSlug.slice(1);
        }
    }

    // 2. Check subject patterns (e.g. "Application to Razorpay", "Swiggy - Interview", "Update from CRED", "Offer of Employment: CRED")
    const subjectMatches = [
        /(?:application to|applying to|role at|position at|update from|interview with|welcome to|offer of employment:\s*)\s*([A-Za-z0-9\s&.-]{2,30}?)(?:\s+engineering|\s+team|\s+[-–:]|\s+for|\.|$)/i,
        /\[([A-Za-z0-9\s&.-]{2,25})\]/i
    ];
    for (const regex of subjectMatches) {
        const m = subject.match(regex);
        if (m && m[1]) {
            return m[1].trim();
        }
    }

    return null;
}

/**
 * Parses and classifies raw recruiter email text.
 *
 * @param {object} email
 * @param {string} email.subject
 * @param {string} email.from
 * @param {string} email.body
 * @param {string} [email.receivedAt]
 * @returns {object} { outcome, confidence, matchedSnippets, companyHint, receivedAt }
 */
export function parseRecruiterEmail({ subject = '', from = '', body = '', receivedAt = null } = {}) {
    const combinedText = `${subject}\n\n${body}`;

    let bestOutcome = CANONICAL_OUTCOMES.RESPONDED;
    let highestConfidence = 0.50;
    let matchedSnippets = [];

    for (const pattern of OUTCOME_PATTERNS) {
        for (const regex of pattern.regexes) {
            const matches = combinedText.match(new RegExp(regex.source, 'gi'));
            if (matches && matches.length > 0) {
                if (pattern.confidence > highestConfidence) {
                    highestConfidence = pattern.confidence;
                    bestOutcome = pattern.outcome;
                    matchedSnippets = [...matches];
                } else if (pattern.confidence === highestConfidence && bestOutcome === pattern.outcome) {
                    matchedSnippets.push(...matches);
                }
            }
        }
    }

    const companyHint = extractCompanyHint(from, subject, body);

    return {
        outcome: bestOutcome,
        confidence: highestConfidence,
        matchedSnippets,
        companyHint,
        body,
        subject,
        from,
        receivedAt: receivedAt || new Date().toISOString()
    };
}

/**
 * Matches an email to an existing application record in SQLite.
 */
export function matchEmailToApplication(db, parsedEmail = {}) {
    if (!parsedEmail.companyHint) return null;

    const companyTerm = `%${parsedEmail.companyHint.toLowerCase().trim()}%`;

    // Query active applications joined with job details
    try {
        const hasCompaniesTable = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companies'").get());
        if (!hasCompaniesTable) {
            const legacyRows = db.prepare(`
                SELECT a.id, a.job_id, a.state, a.recruitment_outcome, a.created_at,
                       j.title AS job_title, j.company_name
                FROM applications a
                LEFT JOIN job_postings j ON a.job_id = j.id
                WHERE LOWER(j.company_name) LIKE ?
                ORDER BY a.created_at DESC
                LIMIT 5
            `).all(companyTerm);
            if (!legacyRows.length) return null;
            if (legacyRows.length === 1) return legacyRows[0];
            const text = `${parsedEmail.subject || ''} ${parsedEmail.body || ''}`.toLowerCase();
            return legacyRows.find(row => row.job_title && text.includes(row.job_title.toLowerCase().trim())) || legacyRows[0];
        }
        const rows = db.prepare(`
            SELECT
                a.id, a.job_id, a.state, a.recruitment_outcome, a.created_at,
                j.title as job_title, c.name as company_name
            FROM applications a
            LEFT JOIN job_postings j ON a.job_id = j.id
            LEFT JOIN companies c ON c.id = COALESCE(a.company_id, j.company_id)
            WHERE LOWER(c.name) LIKE ?
            ORDER BY a.created_at DESC
            LIMIT 5
        `).all(companyTerm);

        if (!rows || rows.length === 0) return null;

        // If single match found, return it
        if (rows.length === 1) return rows[0];

        // If multiple applications for same company, check if email subject/body matches job title
        const text = `${parsedEmail.subject || ''} ${parsedEmail.body || ''}`.toLowerCase();
        for (const r of rows) {
            if (r.job_title && text.includes(r.job_title.toLowerCase().trim())) {
                return r;
            }
        }

        // Default to most recent application for that company
        return rows[0];
    } catch {
        return null;
    }
}

// Minimal mock databases used by a few legacy tests do not have the durable
// proposal table. Production databases use SQLite as the deduplication source.
export const PROCESSED_EMAIL_PROPOSALS = new Map();

function hasProposalTable(db) {
    try {
        return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='recruiter_email_proposals'").get());
    } catch {
        return false;
    }
}

function decodeProposalRow(row, { isDuplicate = false } = {}) {
    if (!row) return null;
    let matchedSnippets = [];
    try { matchedSnippets = JSON.parse(row.matched_snippets_json || '[]'); } catch {}
    return {
        ...row,
        matched_snippets: matchedSnippets,
        is_duplicate: isDuplicate,
        skipped: isDuplicate
    };
}

/**
 * Computes deterministic fingerprint for an inbound email.
 */
export function computeEmailHash(emailData = {}) {
    if (/^[a-f0-9]{64}$/i.test(emailData.rawMessageSha256 || '')) {
        return emailData.rawMessageSha256.toLowerCase();
    }
    const normalize = value => String(value || '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim();
    return crypto.createHash('sha256').update(JSON.stringify({
        from: normalize(emailData.from).toLowerCase(),
        subject: normalize(emailData.subject).toLowerCase(),
        body: normalize(emailData.body)
    })).digest('hex');
}

function recordOutcomeEvent(db, { applicationId, previousOutcome, newOutcome, eventType, actor, payload }) {
    try {
        const columns = new Set(db.prepare('PRAGMA table_info(application_events)').all().map(column => column.name));
        if (columns.has('from_state') && columns.has('to_state') && columns.has('payload')) {
            db.prepare(`
                INSERT INTO application_events (
                    id, application_id, event_type, from_state, to_state, payload, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
            `).run(
                `evt_${crypto.randomUUID().slice(0, 12)}`,
                applicationId,
                eventType,
                previousOutcome || null,
                newOutcome,
                JSON.stringify(payload || {})
            );
            return;
        }
        db.prepare(`
            INSERT INTO application_events (
                application_id, previous_state, new_state, event_type, message,
                payload_json, actor, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
        `).run(
            applicationId,
            previousOutcome || null,
            newOutcome,
            eventType,
            eventType === 'OUTCOME_CONFIRMED_BY_USER'
                ? 'Recruiter email outcome confirmed by user'
                : 'Recruiter email outcome proposal applied',
            JSON.stringify(payload || {}),
            actor
        );
    } catch (error) {
        if (!/no such table/i.test(error.message)) throw error;
    }
}

/**
 * Ingests a recruiter email and produces a candidate outcome change proposal.
 *
 * HUMAN CONFIRMATION GATE:
 * Outcome mutations require confirmed_by_user = true.
 * If requireUserConfirmation is true (default), the proposal remains PENDING_USER_CONFIRMATION
 * and the database outcome is NOT modified until explicitly confirmed.
 *
 * DEDUPLICATION:
 * If an identical email has already been ingested, returns the existing proposal idempotently.
 *
 * @param {object} db - SQLite database
 * @param {object} emailData - { subject, from, body, receivedAt }
 * @param {object} [options]
 * @param {boolean} [options.requireUserConfirmation=true]
 * @returns {object} Proposal record
 */
export function ingestRecruiterEmail(db, emailData = {}, { requireUserConfirmation = true, dryRun = false } = {}) {
    const emailHash = computeEmailHash(emailData);
    const durable = hasProposalTable(db);

    // Persisted UNIQUE(email_hash) is the production idempotency boundary;
    // the process-local map remains only for minimal legacy mock databases.
    const existing = durable
        ? decodeProposalRow(db.prepare('SELECT * FROM recruiter_email_proposals WHERE email_hash = ?').get(emailHash))
        : PROCESSED_EMAIL_PROPOSALS.get(emailHash);
    if (existing) {
        return {
            ...existing,
            is_duplicate: true,
            skipped: true
        };
    }

    const parsed = parseRecruiterEmail(emailData);
    const matchedApp = matchEmailToApplication(db, parsed);

    const proposalId = `outc_prop_${crypto.randomUUID().slice(0, 12)}`;

    const proposal = {
        id: proposalId,
        email_hash: emailHash,
        application_id: matchedApp ? matchedApp.id : null,
        company_name: matchedApp ? matchedApp.company_name : parsed.companyHint,
        job_title: matchedApp ? matchedApp.job_title : null,
        current_outcome: matchedApp?.recruitment_outcome || 'applied',
        proposed_outcome: parsed.outcome,
        confidence: parsed.confidence,
        matched_snippets: parsed.matchedSnippets,
        requires_user_confirmation: requireUserConfirmation,
        status: requireUserConfirmation ? 'PENDING_USER_CONFIRMATION' : 'CONFIRMED',
        is_duplicate: false,
        created_at: new Date().toISOString()
    };

    if (dryRun) return proposal;

    if (durable) {
        const insert = db.prepare(`
            INSERT INTO recruiter_email_proposals (
                id, email_hash, application_id, company_name, job_title, sender, subject,
                received_at, current_outcome, proposed_outcome, confidence,
                matched_snippets_json, requires_user_confirmation, status, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(email_hash) DO NOTHING
        `).run(
            proposal.id,
            proposal.email_hash,
            proposal.application_id,
            proposal.company_name,
            proposal.job_title,
            proposal.from || emailData.from || null,
            emailData.subject || null,
            emailData.receivedAt || null,
            proposal.current_outcome,
            proposal.proposed_outcome,
            proposal.confidence,
            JSON.stringify(proposal.matched_snippets || []),
            requireUserConfirmation ? 1 : 0,
            proposal.status,
            proposal.created_at
        );
        const stored = decodeProposalRow(db.prepare('SELECT * FROM recruiter_email_proposals WHERE email_hash = ?').get(emailHash), {
            isDuplicate: Number(insert.changes) === 0
        });
        if (Number(insert.changes) === 0) return { ...stored, is_duplicate: true, skipped: true };
        Object.assign(proposal, stored);
    } else {
        PROCESSED_EMAIL_PROPOSALS.set(emailHash, proposal);
    }

    // If confirmation is bypassed (e.g. explicitly pre-confirmed automated rule), update DB immediately
    if (!requireUserConfirmation && matchedApp) {
        db.prepare(`
            UPDATE applications
            SET recruitment_outcome = ?, updated_at = CURRENT_TIMESTAMP
            WHERE id = ?
        `).run(parsed.outcome, matchedApp.id);

        recordOutcomeEvent(db, {
            applicationId: matchedApp.id,
            previousOutcome: matchedApp.recruitment_outcome || 'applied',
            newOutcome: parsed.outcome,
            eventType: 'OUTCOME_SYNCED_FROM_EMAIL',
            actor: 'system',
            payload: { subject: parsed.subject, snippets: parsed.matchedSnippets, confidence: parsed.confidence }
        });
    }

    return proposal;
}

export function listOutcomeProposals(db, { status = null } = {}) {
    if (!hasProposalTable(db)) return [...PROCESSED_EMAIL_PROPOSALS.values()];
    if (status) {
        return db.prepare(`
            SELECT * FROM recruiter_email_proposals
            WHERE status = ? ORDER BY created_at DESC, id DESC
        `).all(status).map(row => decodeProposalRow(row));
    }
    return db.prepare('SELECT * FROM recruiter_email_proposals ORDER BY created_at DESC, id DESC')
        .all().map(row => decodeProposalRow(row));
}

export function resolveOutcomeProposal(db, proposalId, action = 'confirm') {
    if (!proposalId || !['confirm', 'reject'].includes(action)) {
        throw new Error('proposalId and action (confirm|reject) are required');
    }
    if (!hasProposalTable(db)) {
        const entry = [...PROCESSED_EMAIL_PROPOSALS.entries()].find(([, p]) => p.id === proposalId);
        if (!entry) throw new Error(`Email proposal ${proposalId} not found`);
        if (action === 'reject') {
            entry[1].status = 'REJECTED';
            entry[1].resolved_at = new Date().toISOString();
            return { proposal_id: proposalId, status: 'REJECTED', confirmed: false };
        }
        const proposal = entry[1];
        if (!proposal.application_id) throw new Error('Cannot confirm an email proposal without a matched application');
        return confirmOutcomeProposal(db, proposal.application_id, proposal.proposed_outcome);
    }

    db.exec('SAVEPOINT resolve_email_proposal');
    try {
        const proposal = db.prepare('SELECT * FROM recruiter_email_proposals WHERE id = ?').get(proposalId);
        if (!proposal) throw new Error(`Email proposal ${proposalId} not found`);
        if (proposal.status !== 'PENDING_USER_CONFIRMATION') throw new Error(`Email proposal ${proposalId} is already ${proposal.status}`);

        let previousOutcome = proposal.current_outcome;
        if (action === 'confirm') {
            if (!proposal.application_id) throw new Error('Cannot confirm an email proposal without a matched application');
            const app = db.prepare('SELECT id, recruitment_outcome FROM applications WHERE id = ?').get(proposal.application_id);
            if (!app) throw new Error(`Application ${proposal.application_id} no longer exists`);
            previousOutcome = app.recruitment_outcome || 'applied';
            db.prepare(`UPDATE applications SET recruitment_outcome = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
                .run(proposal.proposed_outcome, app.id);
            recordOutcomeEvent(db, {
                applicationId: app.id,
                previousOutcome,
                newOutcome: proposal.proposed_outcome,
                eventType: 'OUTCOME_CONFIRMED_BY_USER',
                actor: 'user',
                payload: { confirmed_by_user: true, proposal_id: proposal.id, email_hash: proposal.email_hash }
            });
        }

        const status = action === 'confirm' ? 'CONFIRMED' : 'REJECTED';
        const result = db.prepare(`
            UPDATE recruiter_email_proposals SET status = ?, resolved_at = CURRENT_TIMESTAMP
            WHERE id = ? AND status = 'PENDING_USER_CONFIRMATION'
        `).run(status, proposalId);
        if (Number(result.changes) !== 1) throw new Error(`Email proposal ${proposalId} changed during resolution`);
        db.exec('RELEASE resolve_email_proposal');
        return {
            proposal_id: proposalId,
            application_id: proposal.application_id,
            previous_outcome: previousOutcome,
            updated_outcome: action === 'confirm' ? proposal.proposed_outcome : previousOutcome,
            status,
            confirmed: action === 'confirm'
        };
    } catch (error) {
        try { db.exec('ROLLBACK TO resolve_email_proposal'); } catch {}
        try { db.exec('RELEASE resolve_email_proposal'); } catch {}
        throw error;
    }
}

/**
 * Manually confirms and applies a pending outcome proposal.
 */
export function confirmOutcomeProposal(db, applicationId, newOutcome) {
    if (!applicationId || !newOutcome) {
        throw new Error('applicationId and newOutcome are required');
    }

    if (hasProposalTable(db)) {
        const candidates = db.prepare(`
            SELECT id FROM recruiter_email_proposals
            WHERE application_id = ? AND proposed_outcome = ? AND status = 'PENDING_USER_CONFIRMATION'
            ORDER BY created_at DESC, id DESC
        `).all(applicationId, newOutcome);
        if (candidates.length !== 1) {
            throw new Error(`Expected one matching pending proposal for application ${applicationId}; found ${candidates.length}`);
        }
        return resolveOutcomeProposal(db, candidates[0].id, 'confirm');
    }

    const app = db.prepare(`SELECT id, recruitment_outcome FROM applications WHERE id = ?`).get(applicationId);
    if (!app) {
        throw new Error(`Application ${applicationId} not found`);
    }

    const previousOutcome = app.recruitment_outcome || 'applied';

    db.prepare(`
        UPDATE applications
        SET recruitment_outcome = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
    `).run(newOutcome, applicationId);

    recordOutcomeEvent(db, {
        applicationId,
        previousOutcome,
        newOutcome,
        eventType: 'OUTCOME_CONFIRMED_BY_USER',
        actor: 'user',
        payload: { confirmed_by_user: true }
    });

    return {
        application_id: applicationId,
        previous_outcome: previousOutcome,
        updated_outcome: newOutcome,
        confirmed: true
    };
}

export function parseEmlMessage(raw = '') {
    const rawBytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    const text = rawBytes.toString('utf8');
    const splitIdx = text.search(/\r?\n\r?\n/);
    const headerBlock = splitIdx >= 0 ? text.slice(0, splitIdx) : text;
    const body = splitIdx >= 0 ? text.slice(splitIdx).trim() : '';
    const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
    const getHeader = name => {
        const line = unfolded.split(/\r?\n/).find(row => row.toLowerCase().startsWith(`${name.toLowerCase()}:`));
        return line ? line.slice(line.indexOf(':') + 1).trim() : '';
    };
    return {
        from: getHeader('From'),
        subject: getHeader('Subject'),
        receivedAt: getHeader('Date') || null,
        body,
        rawMessageSha256: crypto.createHash('sha256').update(rawBytes).digest('hex')
    };
}

function loadEnvImapConfig() {
    const env = { ...process.env };
    const envPath = resolve(process.cwd(), '.env');
    if (existsSync(envPath)) {
        try {
            const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
            for (const line of lines) {
                const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
                if (m && !(m[1] in env)) {
                    env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
                }
            }
        } catch {}
    }
    const host = env.CAREER_OPS_IMAP_HOST || '';
    const user = env.CAREER_OPS_IMAP_USER || '';
    const pass = env.CAREER_OPS_IMAP_PASS || '';
    const port = Number(env.CAREER_OPS_IMAP_PORT || 993);
    if (!host || !user || !pass) return null;
    return { host, user, pass, port };
}

async function fetchUnseenImapEmails({ host, port = 993, user, pass, limit = 20 }) {
    return new Promise((resolvePromise, rejectPromise) => {
        const socket = tls.connect({ host, port, servername: host, timeout: 10000 });
        let buffer = Buffer.alloc(0);
        let step = 'GREETING';
        const messages = [];
        let sequenceNumbers = [];
        let messageIndex = 0;
        let nextTag = 1;
        let activeTag = null;

        const finish = (err) => {
            try { socket.end(`a${nextTag++} LOGOUT\r\n`); } catch {}
            socket.destroy();
            if (err) rejectPromise(err);
            else resolvePromise(messages);
        };

        const responseFor = (tag, fromOffset = 0) => {
            const text = buffer.toString('latin1');
            const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const regex = new RegExp(`(?:^|\\r\\n)${escaped} (OK|NO|BAD)[^\\r\\n]*\\r\\n`, 'i');
            const match = regex.exec(text.slice(fromOffset));
            if (!match) return null;
            const prefixLength = match[0].startsWith('\r\n') ? 2 : 0;
            const start = fromOffset + match.index + prefixLength;
            return { status: match[1].toUpperCase(), end: fromOffset + match.index + match[0].length };
        };

        const send = (tag, command, nextStep) => {
            activeTag = tag;
            step = nextStep;
            socket.write(`${tag} ${command}\r\n`);
        };

        const sendFetch = () => {
            if (messageIndex >= sequenceNumbers.length) return finish(null);
            const tag = `a${nextTag++}`;
            send(tag, `FETCH ${sequenceNumbers[messageIndex]} BODY.PEEK[]`, 'FETCH');
        };

        socket.on('timeout', () => finish(new Error('IMAP connection timed out')));
        socket.on('error', (err) => finish(err));
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            while (true) {
                const latin1 = buffer.toString('latin1');
                if (step === 'GREETING') {
                    const end = buffer.indexOf('\r\n');
                    if (end < 0) return;
                    const greeting = buffer.subarray(0, end).toString('utf8');
                    if (!/^\* OK\b/i.test(greeting)) return finish(new Error('IMAP server did not send an OK greeting'));
                    buffer = buffer.subarray(end + 2);
                    const quote = value => {
                        if (/[\r\n\0]/.test(value)) throw new Error('IMAP credentials contain invalid control characters');
                        return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
                    };
                    try {
                        send(`a${nextTag++}`, `LOGIN ${quote(user)} ${quote(pass)}`, 'LOGIN');
                    } catch (error) { return finish(error); }
                    continue;
                }

                if (step === 'LOGIN' || step === 'SELECT' || step === 'SEARCH') {
                    const response = responseFor(activeTag);
                    if (!response) return;
                    const responseText = latin1.slice(0, response.end);
                    buffer = buffer.subarray(response.end);
                    if (response.status !== 'OK') return finish(new Error(`IMAP ${step.toLowerCase()} failed`));
                    if (step === 'LOGIN') send(`a${nextTag++}`, 'SELECT INBOX', 'SELECT');
                    else if (step === 'SELECT') send(`a${nextTag++}`, 'SEARCH UNSEEN', 'SEARCH');
                    else {
                        const search = responseText.match(/^\* SEARCH(.*)$/im);
                        sequenceNumbers = search && search[1].trim()
                            ? search[1].trim().split(/\s+/).slice(-Math.max(1, limit))
                            : [];
                        sendFetch();
                    }
                    continue;
                }

                if (step === 'FETCH') {
                    const literal = /\{(\d+)\}\r\n/.exec(latin1);
                    if (!literal) return;
                    const literalStart = literal.index + literal[0].length;
                    const literalBytes = Number(literal[1]);
                    const literalEnd = literalStart + literalBytes;
                    if (buffer.length < literalEnd) return;
                    const response = responseFor(activeTag, literalEnd);
                    if (!response) return;
                    if (response.status !== 'OK') return finish(new Error('IMAP fetch failed'));
                    messages.push(parseEmlMessage(buffer.subarray(literalStart, literalEnd)));
                    buffer = buffer.subarray(response.end);
                    messageIndex++;
                    sendFetch();
                    continue;
                }
                return;
            }
        });
    });
}

/**
 * Synchronizes recruiter emails from local inbox files (data/emails/*.json|*.eml)
 * and optional IMAP TLS polling when credentials are configured.
 */
export async function syncRecruiterEmails({
    db,
    inboxDir = resolve(process.cwd(), 'data/emails'),
    imapConfig = null,
    dryRun = false,
    requireUserConfirmation = true
} = {}) {
    let processedEmails = 0;
    let pendingProposals = 0;
    let duplicates = 0;
    const errors = [];

    if (inboxDir && existsSync(inboxDir)) {
        const processedDir = join(inboxDir, 'processed');
        const files = readdirSync(inboxDir).filter(f => /\.(json|eml)$/i.test(f));
        for (const file of files) {
            const fullPath = join(inboxDir, file);
            try {
                const raw = readFileSync(fullPath, 'utf8');
                const records = file.toLowerCase().endsWith('.json')
                    ? (Array.isArray(JSON.parse(raw)) ? JSON.parse(raw) : [JSON.parse(raw)])
                    : [parseEmlMessage(raw)];
                for (const email of records) {
                    const prop = ingestRecruiterEmail(db, email, { requireUserConfirmation, dryRun });
                    if (prop.is_duplicate) {
                        duplicates++;
                    } else {
                        processedEmails++;
                        if (prop.status === 'PENDING_USER_CONFIRMATION') pendingProposals++;
                    }
                }
                if (!dryRun) {
                    mkdirSync(processedDir, { recursive: true });
                    renameSync(fullPath, join(processedDir, file));
                }
            } catch (err) {
                errors.push(`${file}: ${err.message}`);
            }
        }
    }

    const effectiveImap = imapConfig || loadEnvImapConfig();
    let imapStatus = 'BLOCKED_CREDENTIALS';
    if (effectiveImap) {
        try {
            const fetched = await fetchUnseenImapEmails(effectiveImap);
            imapStatus = 'SYNCED';
            for (const email of fetched) {
                const prop = ingestRecruiterEmail(db, email, { requireUserConfirmation, dryRun });
                if (prop.is_duplicate) {
                    duplicates++;
                } else {
                    processedEmails++;
                    if (prop.status === 'PENDING_USER_CONFIRMATION') pendingProposals++;
                }
            }
        } catch (err) {
            imapStatus = 'ERROR';
            errors.push(`imap: ${err.message}`);
        }
    }

    return {
        status: errors.length > 0 ? 'partial' : 'synced',
        processedEmails,
        pendingProposals,
        duplicates,
        pendingProposalIds: listOutcomeProposals(db, { status: 'PENDING_USER_CONFIRMATION' }).map(p => p.id),
        imapStatus,
        errors
    };
}

async function runEmailIngestCli(args) {
    const [command, proposalId] = args;
    const db = getDb();
    try {
        if (command === 'list') {
            const statusIndex = args.indexOf('--status');
            const status = statusIndex >= 0 ? args[statusIndex + 1] : null;
            const proposals = listOutcomeProposals(db, { status });
            console.log(JSON.stringify(proposals, null, 2));
            return;
        }
        if (command === 'confirm' || command === 'reject') {
            if (!proposalId || proposalId.startsWith('--')) {
                throw new Error(`Usage: node tracking/email-ingest.mjs ${command} <proposalId>`);
            }
            console.log(JSON.stringify(resolveOutcomeProposal(db, proposalId, command), null, 2));
            return;
        }
        throw new Error('Usage: node tracking/email-ingest.mjs <list [--status STATUS]|confirm <proposalId>|reject <proposalId>>');
    } finally {
        closeDb();
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    runEmailIngestCli(process.argv.slice(2)).catch(error => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
