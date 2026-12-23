/**
 * application/submission/reconcile-outcome.mjs — Uncertain Outcome Reconciliation
 *
 * Implements Milestone 3D Part 13:
 *   - Safely reconciles applications in UNCERTAIN_OUTCOME
 *   - Prevents blind automated resubmissions or duplicate applications
 */

import {
    getApplication,
    getDb,
    updateApplicationState,
    updateApplicationExecution,
    updateRecruitmentOutcome,
    runInTransaction,
    APPLICATION_STATES,
    RECRUITMENT_OUTCOMES
} from '../../db/repo.mjs';
import { getJob, recordApplicationEvent } from '../../db/repo.mjs';
import { existsSync } from 'node:fs';
import { exportApplicationsMarkdown } from '../../tracking/export-tracker.mjs';

/** Reconcile an externally completed application from its exact signed-in listing. */
export function reconcileObservedApplication(applicationId, confirmation, screenshotPath) {
    const app = getApplication(applicationId);
    if (!app) throw new Error('Application not found');
    if (app.state === APPLICATION_STATES.CONFIRMED) return {status:'CONFIRMED',applicationId,alreadyConfirmed:true};
    const metadata = JSON.parse(app.execution_metadata_json || '{}');
    if (['SUBMITTING','SUBMISSION_APPROVED'].includes(app.state) || metadata.humanCheckpoint?.submitAttempted) {
        throw new Error('Use attempted-submission reconciliation for an in-flight or previously attempted application');
    }
    const job = getJob(app.job_id);
    const expected = String(job?.source_job_id || '').match(/(\d+)$/)?.[1] ||
        String(job?.job_url || '').match(/-(\d+)(?:\?|$)/)?.[1];
    let url; try { url = new URL(confirmation?.url); } catch { throw new Error('Invalid observed receipt URL'); }
    if (url.protocol !== 'https:' || job?.source !== 'hirist' || !confirmation?.confirmed || confirmation.scope !== 'hirist_listing' ||
        !expected || confirmation.jobId !== expected || url.pathname.match(/^\/j\/.*-(\d+)\/?$/)?.[1] !== expected ||
        !['www.hirist.com','hirist.com','www.hirist.tech','hirist.tech'].includes(url.hostname) ||
        !screenshotPath || !existsSync(screenshotPath)) throw new Error('Observed application is not bound to the exact Hirist job and screenshot');
    const observedAt = new Date().toISOString();
    runInTransaction(db => {
        db.prepare("UPDATE applications SET state='CONFIRMED',updated_at=CURRENT_TIMESTAMP WHERE id=?").run(applicationId);
        recordApplicationEvent({application_id:applicationId,previous_state:app.state,new_state:'CONFIRMED',
            event_type:'external_submission_observed',actor:'system',message:'Signed-in exact job listing shows Applied; no submit click by this workflow',
            payload_json:{confirmation,screenshotPath,observedAt}});
        updateRecruitmentOutcome(applicationId, RECRUITMENT_OUTCOMES.APPLIED, {actor:'system',reason:'Job-scoped Applied status observed in authenticated browser'});
        updateApplicationExecution(applicationId, {resume_version_id:null,confirmation_reference:confirmation.confirmationReference,
            notes:`${app.notes || ''} [Externally completed application observed; submitted document and exact submission time are unverified.]`.trim(),
            execution_metadata_json:{...metadata,generatedResumeVersionId:app.resume_version_id,
                stagedProfileResume:metadata.profileResume || undefined,profileResumeUsed:null,profileResume:null,
                submittedDocument:{status:'UNVERIFIED',reason:'No upload or saved-profile document was observed at submission time'},
                receipt_screenshot_path:screenshotPath,observedConfirmation:{...confirmation,observedAt},
                humanCheckpoint:metadata.humanCheckpoint?{...metadata.humanCheckpoint,resolvedAt:observedAt,observedExternally:true}:undefined}});
    });
    if (process.env.CAREER_OPS_TEST !== '1') exportApplicationsMarkdown();
    return {status:'CONFIRMED',outcome:'APPLIED',applicationId,observedExternally:true,submittedDocumentVerified:false};
}

/**
 * Scans for applications left in SUBMITTING across process restarts.
 * Because the process terminated mid-submission, the external outcome is ambiguous:
 * transitions them to UNCERTAIN_OUTCOME so they cannot be blindly resubmitted
 * and require explicit reconciliation.
 */
export function recoverInterruptedSubmissions(options = {}) {
    const { logger = null } = options;
    const db = getDb();
    const interrupted = db.prepare(`
        SELECT id, updated_at FROM applications
        WHERE state = '${APPLICATION_STATES.SUBMITTING}'
    `).all();

    for (const app of interrupted) {
        if (logger) logger(`[Recovery] Found interrupted application in SUBMITTING: ${app.id}`);
        updateApplicationState(app.id, APPLICATION_STATES.UNCERTAIN_OUTCOME, {
            actor: 'system',
            eventType: 'interrupted_submission_detected',
            message: 'Application was left in SUBMITTING by an interrupted process. Transitioned to UNCERTAIN_OUTCOME for reconciliation.',
            payload: { previousState: APPLICATION_STATES.SUBMITTING }
        });
        updateApplicationExecution(app.id, {
            error_details: 'Process interrupted during external submission action'
        });
    }

    return interrupted.map(a => a.id);
}

/**
 * Reconciles an application currently in UNCERTAIN_OUTCOME (or interrupted SUBMITTING).
 */
export function reconcileSubmissionOutcome(applicationId, {
    outcome, // 'CONFIRMED' or 'READY_FOR_REVIEW' or 'DRAFTING'
    confirmationReference = null,
    notes = null,
    actor = 'user'
}) {
    const app = getApplication(applicationId);
    if (!app) {
        throw new Error(`Application not found: ${applicationId}`);
    }

    if (app.state === APPLICATION_STATES.SUBMITTING) {
        // Auto-recover interrupted SUBMITTING to UNCERTAIN_OUTCOME before applying target reconciliation outcome
        updateApplicationState(applicationId, APPLICATION_STATES.UNCERTAIN_OUTCOME, {
            actor: 'system',
            eventType: 'interrupted_submission_detected',
            message: 'Interrupted SUBMITTING application identified during reconciliation. Transitioned to UNCERTAIN_OUTCOME.',
            payload: { previousState: APPLICATION_STATES.SUBMITTING }
        });
    } else if (app.state !== APPLICATION_STATES.UNCERTAIN_OUTCOME) {
        throw new Error(`Cannot reconcile application in state "${app.state}". Reconciliation only applies to UNCERTAIN_OUTCOME or interrupted SUBMITTING.`);
    }

    const validOutcomes = [
        APPLICATION_STATES.CONFIRMED,
        APPLICATION_STATES.READY_FOR_REVIEW,
        APPLICATION_STATES.DRAFTING
    ];

    if (!validOutcomes.includes(outcome)) {
        throw new Error(`Invalid reconciliation outcome "${outcome}". Must be one of: ${validOutcomes.join(', ')}`);
    }

    // Perform atomic transaction: State transition + Recruitment Outcome + Submission Receipt
    runInTransaction(() => {
        updateApplicationState(applicationId, outcome, {
            actor,
            eventType: 'outcome_reconciled',
            message: `Manual outcome reconciliation to ${outcome}: ${notes || 'No notes provided'}`,
            payload: { outcome, confirmationReference, notes }
        });

        const executionUpdates = {
            notes: notes ? `${app.notes || ''} [Reconciliation: ${notes}]`.trim() : app.notes
        };

        if (outcome === APPLICATION_STATES.CONFIRMED) {
            executionUpdates.confirmation_reference = confirmationReference;
            executionUpdates.submitted_at = new Date().toISOString();

            updateRecruitmentOutcome(applicationId, RECRUITMENT_OUTCOMES.APPLIED, {
                actor,
                reason: `Reconciled to CONFIRMED: ${notes || 'Manual reconciliation'}`
            });
        }

        updateApplicationExecution(applicationId, executionUpdates);
    });

    // Post-commit: Regenerate canonical markdown projection idempotently
    if (outcome === APPLICATION_STATES.CONFIRMED) {
        try {
            exportApplicationsMarkdown();
        } catch (exportErr) {
            console.error(`[Tracker Export Warning] Failed to regenerate applications.md: ${exportErr.message}`);
        }
    }

    return {
        success: true,
        applicationId,
        previousState: APPLICATION_STATES.UNCERTAIN_OUTCOME,
        newState: outcome,
        confirmationReference
    };
}
