import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium } from 'playwright';
const dir=mkdtempSync(join(tmpdir(),'career-challenge-'));
process.env.CAREER_OPS_TEST='1';process.env.JOB_AGENT_DB_PATH=join(dir,'fixture.db');
const canonical=resolve('data/job_agent.db'); const hash=()=>createHash('sha256').update(readFileSync(canonical)).digest('hex');const before=hash();
const {getDb,closeDb}=await import('./db/db.mjs');const {runMigrations}=await import('./db/migrate.js');runMigrations(getDb(),{quiet:true});
const repo=await import('./db/repo.mjs');
const {detectHumanVerification}=await import('./application/browser/challenge-detector.mjs');
const {saveHumanCheckpoint}=await import('./application/browser/human-checkpoint.mjs');
const {resumeApplicationWorkflow}=await import('./application/apply.mjs');
const {createServer}=await import('node:net');const probe=createServer();await new Promise(r=>probe.listen(0,'127.0.0.1',r));const port=probe.address().port;await new Promise(r=>probe.close(r));
const browser=await chromium.launch({headless:true,args:[`--remote-debugging-port=${port}`]});const page=await browser.newPage();let passed=0;
async function test(name,fn){await fn();passed++;console.log('PASS '+name);}
try {
 await page.route('**/*',r=>r.fulfill({body:'<html></html>',contentType:'text/html'}));
 for(const [name,html,status] of [
 ['recaptcha','<iframe src="https://www.google.com/recaptcha/api2/bframe"></iframe>','CAPTCHA'],
 ['hcaptcha','<iframe src="https://hcaptcha.com/challenge"></iframe>','CAPTCHA'],
 ['turnstile','<iframe src="https://challenges.cloudflare.com/widget"></iframe>','CAPTCHA'],
 ['interstitial','<title>Just a moment...</title>','INTERSTITIAL'],
 ['login','<input type="password">','AUTHENTICATION_REQUIRED'],
 ['MFA','Enter your verification code<input autocomplete="one-time-code">','AUTHENTICATION_REQUIRED'],
 ['passive badge','<div class="grecaptcha-badge">Privacy</div>','CLEAR'],
 ['hidden frame','<iframe style="display:none" src="https://hcaptcha.com/challenge"></iframe>','CLEAR']
 ]) await test(name,async()=>{await page.setContent(html);assert.equal((await detectHumanVerification(page)).status,status);});
 await test('inspection failure blocks',async()=>{const r=await detectHumanVerification({evaluate:async()=>{throw Error('disconnected')}});assert.equal(r.status,'UNABLE_TO_VERIFY');assert.equal(r.blocked,true);});
 const {confirmSubmission}=await import('./application/submission/confirm-submission.mjs');
 await test('redirect mid-inspection recovers without resubmit',async()=>{
    let navigated=false;
    const fake={url:()=>navigated?'https://example.test/confirmation':'https://example.test/apply',
      evaluate:async()=>{navigated=true;throw Error('Execution context was destroyed during navigation');},
      waitForLoadState:async()=>{},isClosed:()=>false};
    assert.equal((await confirmSubmission(fake,null,{timeoutMs:500})).status,'CONFIRMED');
 });
 await test('closed page stays uncertain',async()=>{
    const fake={url:()=> 'https://example.test/apply',evaluate:async()=>{throw Error('Target closed')},isClosed:()=>true};
    const r=await confirmSubmission(fake,null,{timeoutMs:100});assert.equal(r.status,'UNCERTAIN_OUTCOME');assert.equal(r.blockedBy,'UNABLE_TO_VERIFY');
 });
 await test('success text in query is not a receipt',async()=>{
    const fake={url:()=> 'https://example.test/apply?next=/confirmation',evaluate:async()=>({blocked:true,status:'UNABLE_TO_VERIFY',reason:'fixture'})};
    assert.equal((await confirmSubmission(fake,null,{timeoutMs:100})).status,'UNCERTAIN_OUTCOME');
 });
 repo.upsertCompany({id:'company-challenge-fixture',name:'Challenge Fixture',lifecycle_status:'APPROVED'});
 repo.upsertJobPosting({id:'job-challenge-fixture',company_id:'company-challenge-fixture',title:'Software Engineer',job_url:'https://example.test/job',status:'active',source:'generic'});
 repo.upsertApplication({id:'app_challenge_fixture',job_id:'job-challenge-fixture',company_id:'company-challenge-fixture',state:'READY_FOR_REVIEW'});
 const packet=join(dir,'review.md');writeFileSync(packet,'Fixture review');
 getDb().prepare("INSERT INTO resume_versions (id,job_id,format,file_path,tailoring_facts_json) VALUES (?,?,?,?,?)").run('rv-challenge','job-challenge-fixture','pdf',join(dir,'fixture.pdf'),JSON.stringify({pdf_sha256:'a'.repeat(64)}));
 repo.updateApplicationExecution('app_challenge_fixture',{resume_version_id:'rv-challenge',review_packet_path:packet});
 const {computeApplicationPayloadDigest}=await import('./application/submission/policy.mjs');
 const {submitApplication}=await import('./application/submission/submit.mjs');
 const {installSubmitLock}=await import('./application/browser/submit-lock.mjs');
 const authId=repo.createSubmissionAuthorization({scope:'single',application_id:'app_challenge_fixture',max_applications:1,authorized_by:'test',packet_hash:createHash('sha256').update('Fixture review').digest('hex'),resume_version_id:'rv-challenge',payload_digest:computeApplicationPayloadDigest(repo.getApplication('app_challenge_fixture'))});
 const adapter={findSubmitButton:async()=>({selector:'#submit',disabled:false}),detectConfirmation:async()=>null};
 const submitFixture=()=>submitApplication(page,{application:repo.getApplication('app_challenge_fixture'),job:repo.getJob('job-challenge-fixture'),adapter,authorization:repo.getSubmissionAuthorization(authId)});
 await test('pre-submit challenge leaves authorization unused',async()=>{await page.setContent('<iframe src="https://hcaptcha.com/challenge"></iframe>');const r=await submitFixture();assert.equal(r.blockedBy,'CAPTCHA');assert.equal(repo.getSubmissionAuthorization(authId).used_count,0);});
 await test('durable pre-submit checkpoint',async()=>{await saveHumanCheckpoint(page,'app_challenge_fixture',{status:'CAPTCHA',provider:'hcaptcha',reason:'fixture'},{screenshotPath:'fixture.png'});const a=repo.getApplication('app_challenge_fixture');assert.equal(a.state,'NEEDS_USER_INPUT');assert.equal(JSON.parse(a.execution_metadata_json).humanCheckpoint.submitAttempted,false);});
 await test('actual submit pauses on post-click challenge with durable consumed authorization',async()=>{
 getDb().prepare("UPDATE applications SET state='READY_FOR_REVIEW' WHERE id='app_challenge_fixture'").run();
 await page.setContent(`<form onsubmit="event.preventDefault();window.clicks++;document.body.insertAdjacentHTML('beforeend','<iframe src=https://hcaptcha.com/challenge></iframe>')"><button id="submit">Submit</button></form><script>window.clicks=0</script>`);
 await installSubmitLock(page);const r=await submitFixture();assert.equal(r.status,'UNCERTAIN_OUTCOME');assert.equal(await page.evaluate(()=>window.clicks),1);assert.equal(repo.getSubmissionAuthorization(authId).used_count,1);
 const cp=JSON.parse(repo.getApplication('app_challenge_fixture').execution_metadata_json).humanCheckpoint;assert.equal(cp.submitAttempted,true);assert.equal(cp.resumeDigest,'a'.repeat(64));assert.equal(cp.authorizationId,authId);
 await saveHumanCheckpoint(page,'app_challenge_fixture',{status:'AUTHENTICATION_REQUIRED',reason:'expired session'},{screenshotPath:'fixture.png'});assert.equal(JSON.parse(repo.getApplication('app_challenge_fixture').execution_metadata_json).humanCheckpoint.submitAttempted,true);
 });
 await test('resume blocked session does not navigate or fill',async()=>{await page.setContent('<input type="password">');const r=await resumeApplicationWorkflow('app_challenge_fixture',{browserSession:{getPage:async()=>page,navigate:async()=>{throw Error('unexpected navigation')}},headless:true});assert.equal(r.blockedBy,'AUTHENTICATION_REQUIRED');assert.equal(repo.getApplication('app_challenge_fixture').state,'UNCERTAIN_OUTCOME');});
 await test('confirmation-first recovery never submits',async()=>{await page.setContent('<p>Your application was successfully submitted.</p><button onclick="window.clicks++">Submit</button><script>window.clicks=0</script>');const r=await resumeApplicationWorkflow('app_challenge_fixture',{browserSession:{getPage:async()=>page,navigate:async()=>{throw Error('unexpected navigation')}},confirmationTimeoutMs:100});assert.equal(r.status,'CONFIRMED');assert.equal(await page.evaluate(()=>window.clicks),0);assert.equal(repo.getApplication('app_challenge_fixture').recruitment_outcome,'APPLIED');});
 await test('CDP reconnect finds same tab after URL change; missing tab fails closed',async()=>{
 const {createBrowserSession}=await import('./application/browser/session.mjs');
 const target=await page.context().newCDPSession(page);const targetId=(await target.send('Target.getTargetInfo')).targetInfo.targetId;await target.detach();
 await page.goto('data:text/html,Confirmation');
 const session=await createBrowserSession({headless:false,cdpUrl:`http://127.0.0.1:${port}`,reuseOpenPage:true,requireExistingPage:true,expectedUrl:'https://example.test/old-url',expectedTargetId:targetId,preserveCdpPage:true});
 assert.equal((await session.getPage()).url(),'data:text/html,Confirmation');await session.close();assert.equal(page.isClosed(),false);
 await assert.rejects(()=>createBrowserSession({headless:false,cdpUrl:`http://127.0.0.1:${port}`,reuseOpenPage:true,requireExistingPage:true,expectedTargetId:'missing-target'}),/Checkpoint tab is missing/);
 });
 await test('confirmed application cannot resume again',async()=>{await assert.rejects(()=>resumeApplicationWorkflow('app_challenge_fixture',{browserSession:{getPage:async()=>page}}),/cannot be resumed/);});
 assert.equal(hash(),before);console.log(`${passed} PASSED, 0 FAILED; canonical SHA-256 unchanged`);
} finally {await browser.close();closeDb();rmSync(dir,{recursive:true,force:true});const receipt=resolve('output/screenshots/app_challenge_fixture_confirmation.png');if(existsSync(receipt))rmSync(receipt);for(const suffix of ['human','uncertain']){const f=resolve(`output/screenshots/app_challenge_fixture_${suffix}.png`);if(existsSync(f))rmSync(f);}}
