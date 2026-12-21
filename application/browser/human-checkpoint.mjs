import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { getApplication, getResumeVersion, updateApplicationExecution, updateApplicationState } from '../../db/repo.mjs';

export async function saveHumanCheckpoint(page, applicationId, verification, { submitAttempted = false, authorizationId = null, screenshotPath = null, persistOnly = false } = {}) {
    const app = getApplication(applicationId);
    const metadata = JSON.parse(app.execution_metadata_json || '{}');
    // Once a click may have happened, never downgrade this evidence on later pauses.
    submitAttempted ||= Boolean(metadata.humanCheckpoint?.submitAttempted);
    const resume = app.resume_version_id ? getResumeVersion(app.resume_version_id) : null;
    let digest = null;
    try { digest = JSON.parse(resume?.tailoring_facts_json || '{}').pdf_sha256 || null; } catch {}
    let screenshotError = null;
    if (!screenshotPath) {
        try {
            const dir = resolve('output/screenshots'); mkdirSync(dir, { recursive: true });
            screenshotPath = resolve(dir, `${applicationId.replace(/[^a-z0-9_-]/gi, '_')}_human.png`);
            await page.screenshot({ path: screenshotPath, fullPage: true, timeout: 10000 });
        } catch (err) { screenshotPath = null; screenshotError = err.message; }
    }
    let portalUrl = app.portal_url;
    try { portalUrl = page.url() || portalUrl; } catch {}
    let browserTargetId = metadata.humanCheckpoint?.browserTargetId || null;
    if (page.context?.().newCDPSession) {
        let cdp;
        try { cdp = await page.context().newCDPSession(page); browserTargetId = (await cdp.send("Target.getTargetInfo")).targetInfo.targetId; } catch {}
        finally { await cdp?.detach().catch(() => {}); }
    }
    const checkpoint = {
        browserTargetId,
        applicationId, portalUrl, screenshotPath, screenshotError,
        resumeVersionId: app.resume_version_id, resumeDigest: digest,
        completedFields: metadata.completedFields || [], submitAttempted,
        authorizationId: authorizationId || metadata.humanCheckpoint?.authorizationId || null,
        status: verification.status, provider: verification.provider || null,
        reason: verification.reason, createdAt: new Date().toISOString()
    };
    const state = submitAttempted ? 'UNCERTAIN_OUTCOME' : verification.status === 'AUTHENTICATION_REQUIRED' ? 'AUTHENTICATION_REQUIRED' : 'NEEDS_USER_INPUT';
    updateApplicationExecution(applicationId, { execution_metadata_json: { ...metadata, humanCheckpoint: checkpoint } });
    if (!persistOnly && app.state !== state) updateApplicationState(applicationId, state, { actor: 'system', eventType: 'human_verification_checkpoint', message: verification.reason || verification.status });
    return { applicationId, status: state, blockedBy: verification.status, reason: verification.reason, humanCheckpoint: checkpoint };
}
