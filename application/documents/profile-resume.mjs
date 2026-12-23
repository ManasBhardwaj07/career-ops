import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { getResumeVersion } from '../../db/repo.mjs';
import { getPdfPageCount } from '../../resume/validate-pdf.mjs';

const portals = new Set(['hirist', 'instahyre', 'cutshort']);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');

export function profileResumeAllowed(portal, policy = {}) {
    return portals.has(portal) && policy.profile_resume_mode === true &&
        Array.isArray(policy.profile_resume_portals) && policy.profile_resume_portals.includes(portal);
}

export function getApprovedProfileResume(portal, policy = {}) {
    if (!profileResumeAllowed(portal, policy)) return null;
    const approval = policy.profile_resume_approvals?.[portal];
    if (!approval?.approved_at || !approval?.account_email || !/^[a-f0-9]{64}$/i.test(approval.sha256 || '') ||
        !/^[a-f0-9]{64}$/i.test(approval.profile_snapshot_sha256 || '')) {
        throw new Error('Profile resume requires explicit document, account and saved-profile approval');
    }
    const resume = getResumeVersion(approval.resume_version_id);
    const registered = JSON.parse(resume?.tailoring_facts_json || '{}').pdf_sha256 || resume?.file_hash || resume?.sha256;
    if (!resume?.file_path || registered?.toLowerCase() !== approval.sha256.toLowerCase()) {
        throw new Error('Profile resume approval does not match its registered PDF digest');
    }
    const bytes = readFileSync(resume.file_path);
    if (sha(bytes) !== approval.sha256.toLowerCase() || getPdfPageCount(bytes) !== 1) {
        throw new Error('Profile resume integrity violation: approved local PDF changed or is not one page');
    }
    return resume;
}

/** Never infer a saved resume from an absent upload field or a metadata boolean. */
export async function verifyProfileResume(page, adapter, resumeVersion, policy = {}) {
    if (!adapter.supportsProfileResume || !profileResumeAllowed(adapter.name, policy)) {
        throw new Error('Profile-resume mode is disabled for this portal');
    }
    if (await page.locator('input[type="file"]').count()) {
        throw new Error('An upload control exists; profile-resume mode cannot replace per-job upload verification');
    }
    const approved = getApprovedProfileResume(adapter.name, policy);
    if (approved.id !== resumeVersion?.id) throw new Error('Application resume differs from the approved profile document');
    const current = await adapter.inspectProfileResume(page);
    const approval = policy.profile_resume_approvals[adapter.name];
    const digest = sha(current.bytes);
    if (digest !== approval.sha256.toLowerCase() || getPdfPageCount(current.bytes) !== 1) {
        throw new Error('Portal saved resume differs from the approved one-page PDF');
    }
    if (current.accountEmail?.toLowerCase() !== approval.account_email.toLowerCase() ||
        current.profileSnapshotSha256 !== approval.profile_snapshot_sha256) {
        throw new Error('Portal account or saved notice/CTC values changed after approval');
    }
    const proof = { verified: true, portal: adapter.name, resumeVersionId: approved.id, sha256: digest,
        filename: current.filename, accountEmail: current.accountEmail,
        profileSnapshotSha256: current.profileSnapshotSha256, verifiedAt: new Date().toISOString(),
        knownLimitations: approval.known_limitations || [] };
    adapter.profileResumeProof = proof;
    return proof;
}

export async function resolveApplicationResume(page, adapter, resumeVersion, pdfPath, policy = {}) {
    const isApprovedProfile = Object.values(policy.profile_resume_approvals || {})
        .some(approval => approval?.resume_version_id === resumeVersion?.id);
    if (!adapter.supportsProfileResume && isApprovedProfile) {
        return { success: false, error: 'Resolved ATS requires a tailored per-job PDF; a portal-profile document cannot be substituted. Restage the employer ATS URL.' };
    }
    if (adapter.supportsProfileResume && profileResumeAllowed(adapter.name, policy) &&
        await page.locator('input[type="file"]').count() === 0) {
        try {
            const proof = await verifyProfileResume(page, adapter, resumeVersion, policy);
            return { success: false, profileResumeUsed: true, profileResumeVerified: true, profileResume: proof };
        } catch (error) { return { success: false, error: error.message }; }
    }
    return adapter.attachResume(page, { resumeVersion, pdfPath });
}
