import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { chromium } from 'playwright';
import { createServer } from 'node:net';

const root = mkdtempSync(join(tmpdir(), 'career-multi-portal-'));
process.env.CAREER_OPS_TEST = '1';
process.env.JOB_AGENT_DB_PATH = join(root, 'fixture.db');
const canonical = resolve('data/job_agent.db');
const digest = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const before = digest(canonical);
const tracker = resolve('data/applications.md'); const trackerBefore = digest(tracker);
const { getDb, closeDb } = await import('./db/db.mjs');
const { runMigrations } = await import('./db/migrate.js'); runMigrations(getDb(), {quiet: true});
const { detectApplicationPortal } = await import('./application/detection/detect-portal.mjs');
const { getAdapterForPortal } = await import('./application/adapters/index.mjs');
const { resolveOutboundApplyUrl, toApplicationUrl, isRestrictedJobBoardUrl } = await import('./application/detection/resolve-apply-url.mjs');
const { installSubmitLock, clickAuthorizedSubmit } = await import('./application/browser/submit-lock.mjs');
const { confirmSubmission } = await import('./application/submission/confirm-submission.mjs');
const { mapFieldsToCandidateData, detectIntentFromField } = await import('./application/autofill/answer-mapper.mjs');
const source = new DatabaseSync(canonical, {readOnly: true});
let resume;
try {
    for (const row of source.prepare('SELECT * FROM resume_versions ORDER BY created_at DESC').all()) {
        const hash = JSON.parse(row.tailoring_facts_json || '{}').pdf_sha256;
        if (hash && row.file_path && existsSync(row.file_path) && hash.toLowerCase() === digest(row.file_path)) { resume = {...row, file_hash:hash}; break; }
    }
} finally { source.close(); }
assert(resume, 'A registered, digest-verified local PDF is required for attachment integration tests');
const server = createServer(); await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port; await new Promise(r => server.close(r));
const context = await chromium.launchPersistentContext(join(root,'profile'), {headless:true, args:[`--remote-debugging-port=${port}`]});
const page = context.pages()[0];
await page.route('**/*', route => route.fulfill({contentType:'text/html', body:'<html></html>'}));
let passed = 0;
async function test(name, operation) { await operation(); passed++; console.log('PASS ' + name); }
try {
    const portals = {internshala:'https://internshala.com/internship/detail/fixture',instahyre:'https://www.instahyre.com/job-1-fixture',
        wellfound:'https://wellfound.com/jobs/1-fixture',cutshort:'https://cutshort.io/job/fixture',
        workable:'https://apply.workable.com/fixture/j/AABBCCDDEE/',recruitee:'https://fixture.recruitee.com/o/developer'};
    for (const [type, url] of Object.entries(portals)) {
        const adapter = getAdapterForPortal(type);
        await test(type + ' URL detection', async () => assert.equal((await detectApplicationPortal(url)).type, type));
        await test(type + ' login pause', async () => {
            await page.setContent('<h1>Sign in</h1><input type=password>');
            assert.equal((await adapter.prepareForm(page)).status, 'AUTHENTICATION_REQUIRED');
        });
        await test(type + ' challenge pause', async () => {
            await page.setContent('<iframe src="https://challenges.cloudflare.com/widget"></iframe>');
            const r = await adapter.prepareForm(page); assert(r.blocked); assert.equal(r.status,'CAPTCHA');
        });
        await test(type + ' fill, verified PDF upload and controlled fixture confirmation', async () => {
            await page.setContent(`<form onsubmit="event.preventDefault();window.submissions++;document.body.innerHTML='<p>Thank you for applying</p>'">
              <label for=full_name>Name</label><input id=full_name name=full_name required>
              <label for=email>Email</label><input id=email name=email type=email required>
              <label for=resume>Resume</label><input id=resume name=resume type=file required>
              <button type=submit>Submit application</button></form><script>window.submissions=0</script>`);
            await installSubmitLock(page); assert.equal((await adapter.prepareForm(page)).status,'CLEAR');
            const fields = await adapter.detectFields(page);
            const mapping = mapFieldsToCandidateData(fields, {candidateFacts:[
                {id:'fixture-name',category:'identity',identifier:'full_name',value:'Jordan Example',verified:1},
                {id:'fixture-email',category:'contact',identifier:'email',value:'jordan@example.test',verified:1}
            ], candidateAnswers:[], resumePath:resume.file_path, db:getDb(),applicationId:'app_fixture_portal'});
            const fill = await adapter.fill(page, mapping.mappings); assert.equal(fill.failedCount || 0,0);
            const upload = await adapter.attachResume(page,{resumeVersion:resume}); assert(upload.success);
            assert.equal(await page.evaluate(()=>window.submissions),0);
            assert.equal((await adapter.validateForm(page)).valid,true);
            const button = await adapter.findSubmitButton(page); assert(button);
            await clickAuthorizedSubmit(page,button.selector);
            assert.equal((await confirmSubmission(page,adapter,{timeoutMs:1000,outputDir:root})).status,'CONFIRMED');
            assert.equal(await page.evaluate(()=>window.submissions),1);
        });
    }
    await test('domain names in paths or hostile hostname suffixes do not select portal adapters', async () => {
        for (const url of ['https://evil.example/path/greenhouse.io','https://wellfound.com.evil.example/jobs/1'])
            assert.equal((await detectApplicationPortal(url)).type,'generic');
    });
    for (const [listing, target] of [['https://himalayas.app/jobs/fixture','https://job-boards.greenhouse.io/fixture/jobs/123'],
        ['https://weworkremotely.com/remote-jobs/fixture','https://jobs.ashbyhq.com/fixture/00000000-0000-4000-8000-000000000001']]) {
        await test('outbound ATS resolution ' + listing, async () => {
            await page.setContent(`<a href="${target}">Apply on company site</a>`);
            assert.equal((await resolveOutboundApplyUrl(page,listing)).url,target);
        });
    }
    await test('outbound resolution waits for hydrated listing links', async () => {
        const target='https://job-boards.greenhouse.io/fixture/jobs/123';
        await page.setContent(`<div class="react-loading-skeleton">Loading</div><script>setTimeout(()=>document.body.innerHTML='<a href="${target}">Apply</a>',200)</script>`);
        assert.equal((await resolveOutboundApplyUrl(page,'https://himalayas.app/jobs/fixture')).url,target);
    });
    await test('unresolved loading placeholders fail closed instead of claiming no employer link', async () => {
        await page.setContent('<div class="react-loading-skeleton">Loading</div>');
        assert.equal((await resolveOutboundApplyUrl(page,'https://himalayas.app/jobs/fixture',{readinessTimeoutMs:100})).status,'UNABLE_TO_VERIFY');
    });
    await test('ambiguous, private and hostile outbound URLs never resolve', async () => {
        await page.setContent('<a href="https://job-boards.greenhouse.io/f/jobs/1">Apply</a><a href="https://job-boards.greenhouse.io/f/jobs/2">Apply</a>');
        assert.equal((await resolveOutboundApplyUrl(page,'https://himalayas.app/jobs/f')).status,'AMBIGUOUS');
        await page.setContent('<a href="http://127.0.0.1/apply">Apply</a><a href="https://greenhouse.io.evil.test/jobs/1">Apply</a>');
        assert.equal((await resolveOutboundApplyUrl(page,'https://himalayas.app/jobs/f')).status,'NOT_FOUND');
        await page.setContent('<footer><a href="https://job-boards.greenhouse.io/f/jobs/1">Apply</a></footer><a href="https://job-boards.greenhouse.io/f/jobs/2">Other jobs</a>');
        assert.equal((await resolveOutboundApplyUrl(page,'https://himalayas.app/jobs/f')).status,'NOT_FOUND');
    });
    await test('ambiguous one-click apply is never clicked while staging', async () => {
        await page.setContent('<button type=button onclick="window.clicked=true">Apply</button>');
        assert((await getAdapterForPortal('instahyre').prepareForm(page)).blocked);
        assert.equal(await page.evaluate(()=>Boolean(window.clicked)),false);
    });
    await test('Wellfound site search alone cannot qualify a listing as an application form', async () => {
        await page.setContent('<input type=text id=search name=search aria-label="Search everything"><button type=button onclick="window.sent=true">Apply</button>');
        const adapter = getAdapterForPortal('wellfound');
        const result = await adapter.prepareForm(page);
        assert(result.blocked);
        assert.equal(result.status, 'NEEDS_USER_INPUT');
        assert.equal(await page.evaluate(() => Boolean(window.sent)), false);
        await page.setContent('<input type=search><form><input name=full_name required></form>');
        assert.equal((await adapter.prepareForm(page)).status, 'CLEAR');
    });
    await test('navigation or DOM inspection errors fail closed', async () => {
        let calls=0;const fake={evaluate:async()=>{if(!calls++)return {blocked:false,status:'CLEAR'};throw Error('Execution context was destroyed');}};
        const result=await getAdapterForPortal('wellfound').prepareForm(fake);
        assert.equal(result.status,'UNABLE_TO_VERIFY');assert(result.blocked);
        assert.equal((await resolveOutboundApplyUrl({evaluate:async()=>{throw Error('unavailable')}},'https://himalayas.app/jobs/f')).status,'UNABLE_TO_VERIFY');
    });
    await test('safe form URL transforms and hired-question intent', async () => {
        assert(toApplicationUrl(portals.workable).endsWith('/apply'));
        assert(toApplicationUrl(portals.recruitee).endsWith('/c/new'));
        assert.equal(toApplicationUrl('https://apply.workable.com/j/AABBCCDDEE', {source:'workable',boardIdentifier:'fixture',raw:{shortcode:'AABBCCDDEE'}}), 'https://apply.workable.com/fixture/j/AABBCCDDEE/apply/');
        assert.equal(toApplicationUrl('https://fixture.example/o/developer', {source:'recruitee',boardIdentifier:'fixture',raw:{slug:'developer'}}), 'https://fixture.recruitee.com/o/developer/c/new');
        assert.equal(detectIntentFromField({label:'Why should you be hired for this role?'}),'why_role');
    });
    await test('native restricted boards are blocked while external ATS links remain usable', async () => {
        const {runApplicationWorkflow} = await import('./application/apply.mjs');
        for (const url of ['https://www.naukri.com/job-listings/1','https://in.indeed.com/viewjob?jk=1','https://www.linkedin.com/jobs/view/1']) {
            assert(isRestrictedJobBoardUrl(url));
            await assert.rejects(()=>runApplicationWorkflow(url,{logger:()=>{}}),/PERMISSION_REQUIRED/);
        }
        assert.equal(isRestrictedJobBoardUrl('https://job-boards.greenhouse.io/fixture/jobs/1'),false);
    });
    await test('CDP session bridge keeps cookies in memory and rejects unapproved destinations', async () => {
        await context.addCookies([{name:'_angellist_session',value:'synthetic-fixture-cookie',domain:'.wellfound.com',path:'/'}]);
        await page.goto('https://wellfound.com/login');
        await page.setContent('<h1>Sign in</h1><input type=password>');
        const {connectCandidatePortalSession} = await import('./discovery/sessions/edge-cdp.mjs');
        const session = await connectCandidatePortalSession(`http://127.0.0.1:${port}`);
        try { assert(session.sessionProviders.includes('wellfound')); assert(session.vault.hasValidSession('wellfound'));
            assert.equal((await session.inspect('wellfound')).status,'AUTHENTICATION_REQUIRED');
            await assert.rejects(()=>session.fetch('wellfound','http://127.0.0.1/private'),/destination/);
        } finally { await session.close(); }
        assert.equal(page.isClosed(),false);
    });
    const card = `<div id="individual_internship_1" data-href='/job/detail/fixture'>
        <a class="job-title-href">Junior Web Developer</a><p class="company-name">Fixture Employer</p>
        <p class="row-1-item locations">Pune</p><span class="mobile">INR 500000 /year</span>
        <i class="ic-16-briefcase"></i><span>1 year(s)</span></div>`;
    const detail = `<link rel='canonical' href='https://internshala.com/job/detail/fixture'>
        <div id="individual_internship_1"></div><script type="application/ld+json">
        {"@type":"JobPosting","title":"Junior Web Developer","description":"<p>Build APIs &amp; tests</p>",
        "hiringOrganization":{"name":"Fixture Employer"}}</script>`;
    const response = text => ({ok:true,status:200,text:async()=>text});
    const { InternshalaAdapter, parseInternshalaCards } = await import('./discovery/adapters/internshala-adapter.mjs');
    const fixture = fetchFn => new InternshalaAdapter({fetchFn,quarantine:{isSourceQuarantined:()=>false,recordSourceRun:()=>{}}});
    await test('Internshala SSR binds full job descriptions to a deduplicated listing', async () => {
        const result = await fixture(async url => response(url.includes('/detail/') ? detail : card + card)).fetchJobs();
        assert.equal(result.jobs.length,1);
        const [job] = result.jobs;
        assert.equal(job.location,'Pune');
        assert.equal(job.source_job_id,'internshala_1');
        assert.match(job.description,/1 year\.[\s\S]+500000[\s\S]+Build APIs & tests/);
        assert.equal(job.applicant_eligibility,null);
    });
    await test('Internshala normalizes only explicit Country IN and prioritizes fresher roles', async () => {
        const fresh = card.replace('1 year(s)','No experience required').replace('Pune','Work from home');
        const other = card.replace('internship_1','internship_2').replace('fixture','elsewhere');
        const india = detail.replace('"@type"', '"applicantLocationRequirements":{"@type":"Country","name":"IN"},"@type"');
        const result = await fixture(async url => response(url.includes('/detail/') ? india : other + fresh))
            .fetchJobs({maxDetailJobs:1});
        assert.equal(result.jobs[0].applicant_eligibility,'Open to India');
        const {eligibilityCheck} = await import('./matching/pipeline.mjs');
        const remoteGate = facts => eligibilityCheck(result.jobs[0],facts).gates.find(g=>g.gate==='remote_eligibility');
        assert.equal(remoteGate([]).outcome,'UNKNOWN');
        assert.equal(remoteGate([{id:'fixture-auth',category:'work_authorization',identifier:'work_authorization_india',
            value:'Yes',verified:1}]).outcome,'PASS');
        assert.equal(result.jobs[0].source_job_id,'internshala_1');
    });
    await test('Internshala annual INR range reaches the matcher with both endpoints intact', async () => {
        const {normalizeCompensation} = await import('./matching/pipeline.mjs');
        const range = card.replace('INR 500000 /year','₹ 3,00,000 - 4,50,000 /year');
        const result = await fixture(async url=>response(url.includes('/detail/') ? detail : range)).fetchJobs();
        const parsed = normalizeCompensation(result.jobs[0].description);
        assert.equal(parsed.minLpa,3);
        assert.equal(parsed.maxLpa,4.5);
    });
    await test('Internshala SSR extracts internship stipends and ignores unrelated links', async () => {
        const html = card.replace('/job/','/internship/').replace('mobile','stipend').replace('500000 /year','12000 /month');
        const [entry] = parseInternshalaCards(html);
        assert(entry.internship);
        assert.equal(entry.compensation,'INR 12000 /month');
        assert.throws(()=>parseInternshalaCards(card.replace('/job/detail/fixture','https://other.example/')),/Unrecognized/);
    });
    await test('Internshala rejects mismatched identities and skips expired details', async () => {
        for(const bad of [detail.replace('internship_1','internship_2'),detail.replace('fixture','elsewhere'),detail.replace('Fixture Employer','Other')]){
            const result = await fixture(async url=>response(url.includes('/detail/') ? bad : card)).fetchJobs();
            assert.equal(result.status,'ERROR'); assert.equal(result.jobs.length,0);
        }
        const expired = detail.replace('"@type"', '"validThrough":"2001-01-01","@type"');
        const result = await fixture(async url=>response(url.includes('/detail/') ? expired : card)).fetchJobs();
        assert.equal(result.jobs.length,0); assert(!result.error);
    });
    await test('Internshala stops on login, challenges, unknown layouts and HTTP 403 without retries', async () => {
        for(const [res,status] of [[response('<title>Login</title>'),'AUTHENTICATION_REQUIRED'],
            [response('Verify you are human'),'BLOCKED_BY_CHALLENGE'],[response('<h1>New layout</h1>'),'ERROR'],
            [{ok:false,status:403},'BLOCKED_BY_WAF']]){
            let calls=0;
            const result=await fixture(async()=>{calls++;return res;}).fetchJobs();
            assert.equal(result.status,status); assert.equal(calls,1); assert.equal(result.jobs.length,0);
        }
    });
    await test('candidate portal scan uses existing registry and respects dry-run isolation', async () => {
        const {runScanner} = await import('./scan-sqlite.mjs');
        const file = join(root,'portals.yml'); writeFileSync(file,'candidate_portals:\n  - provider: internshala\n    enabled: true\n');
        const r = await runScanner({dryRun:true,filterSource:'candidate_portals',portalsPath:file,
            quarantine:{isSourceQuarantined:()=>false,recordSourceRun:()=>{},getSourceQuarantineStatus:()=>null},
            fetchFn:async url=>response(url.includes('/detail/') ? detail : card)});
        assert.equal(r.candidatePortalsScanned,1); assert.equal(r.normalizedCount,1); assert.equal(r.errors.length,0);
        const publicOnly = await runScanner({dryRun:true,feedsOnly:true,portalsPath:file,
            fetchFn:async()=>{throw new Error('Candidate portal contacted by public scan');}});
        assert.equal(publicOnly.candidatePortalsScanned,0);
        assert.equal(publicOnly.feedsScanned,0);
    });
    await test('Hirist public GET schema preserves employer, location, experience and early-career filtering', async () => {
        const {HiristAdapter} = await import('./discovery/adapters/hirist-adapter.mjs');
        let calls=0;
        const adapter=new HiristAdapter({quarantine:{isSourceQuarantined:()=>false,recordSourceRun:()=>{}},
            fetchFn:async(url,options)=>{calls++;assert.equal(options.method,'GET');assert.equal(new URL(url).hostname,'gladiator.hirist.com');
                return {ok:true,status:200,json:async()=>({data:[
                    {id:101,title:'Junior Node.js Developer',min:0,max:1,companyData:{companyName:'Fixture Employer'},locations:[{name:'Bengaluru'}],tags:[{name:'Node.js',isMandatory:true}]},
                    {id:102,title:'Senior Developer',min:5,max:8,companyData:{companyName:'Fixture Employer'},locations:[{name:'Bengaluru'}]}
                ],hasMore:false})};}});
        const result=await adapter.fetchJobs({categoryIds:[1,2,16],maxExperienceYears:1,maxPages:2});
        assert.equal(calls,3);assert.equal(result.fetchedCount,6);assert.equal(result.jobs.length,1);assert.equal(result.duplicateInSourceCount,2);
        assert.equal(result.jobs[0].company_name,'Fixture Employer');assert.equal(result.jobs[0].location,'Bengaluru');
        assert.match(result.jobs[0].description,/Experience: 0-1 years/);assert.match(result.jobs[0].job_url,/hirist\.com\/j\/junior-node-js-developer-101/);
    });
    await test('GraphQL schema errors cannot masquerade as a healthy empty Wellfound feed', async () => {
        const {WellfoundAdapter} = await import('./discovery/adapters/wellfound-adapter.mjs');
        const adapter=new WellfoundAdapter({vault:{hasValidSession:()=>true,loadSession:()=>({}),getCookieHeader:()=>''},
            fetchFn:async()=>({status:200,ok:true,text:async()=>JSON.stringify({errors:[{message:'Unknown fixture field'}]})})});
        const result=await adapter.fetchJobs();assert.equal(result.status,'UPSTREAM_ERROR');assert.equal(result.jobs.length,0);
    });
    await test('Hirist full detail hydration verifies IDs and preserves the actual JD instead of search tags', async () => {
        const {HiristAdapter} = await import('./discovery/adapters/hirist-adapter.mjs');
        let wrongId=false;
        const adapter=new HiristAdapter({quarantine:{isSourceQuarantined:()=>false,recordSourceRun:()=>{}},fetchFn:async(url)=>({ok:true,status:200,json:async()=>
            new URL(url).pathname.endsWith('/detail') ? {data:{id:wrongId?999:101,introText:'<p>Build frontend applications using React or another framework.</p>'}}
            : {data:[{id:101,title:'Frontend Engineer',min:0,max:1,companyData:{companyName:'Fixture Employer'},locations:[{name:'India'}],tags:[{name:'UnverifiedSearchTag',isMandatory:true}]}],hasMore:false}})});
        const result=await adapter.fetchJobs({fetchDetails:true,maxExperienceYears:1});
        assert.equal(result.jobs.length,1);assert.match(result.jobs[0].description,/Build frontend/);assert(!result.jobs[0].description.includes('Required: UnverifiedSearchTag'));
        wrongId=true;const blocked=await adapter.fetchJobs({fetchDetails:true,maxExperienceYears:1});assert.equal(blocked.jobs.length,0);assert.match(blocked.error,/ID mismatch/);
    });
    await test('application workflow persists native login checkpoint without submitting', async () => {
        const repo = await import('./db/repo.mjs');
        const {runApplicationWorkflow} = await import('./application/apply.mjs');
        repo.upsertCompany({id:'company-fixture-native',name:'Fixture Native',lifecycle_status:'APPROVED',policy_status:'permitted'});
        repo.upsertJobPosting({id:'job_fixture_native',company_id:'company-fixture-native',title:'Junior Backend Engineer',
            job_url:'https://wellfound.com/jobs/123-fixture',source:'wellfound',status:'active',location:'India',description:'Node.js services'});
        repo.insertJobEvaluationRun({job_id:'job_fixture_native',eval_version:'fixture',tier1_passed:1,tier2_eligibility:'PASS',tier2_gates_json:'[]',tier3_match_score:0.9,recommendation:'APPLY'});
        repo.insertResumeVersion({...resume,id:'rv-fixture-native',job_id:'job_fixture_native'});
        repo.upsertApplication({id:'app_fixture_native',job_id:'job_fixture_native',company_id:'company-fixture-native',state:'NOT_STARTED',resume_version_id:'rv-fixture-native'});
        await page.goto('https://wellfound.com/jobs/123-fixture');
        const result=await runApplicationWorkflow('job_fixture_native',{dryRun:true,headless:true,logger:()=>{},
            htmlContent:'<h1>Sign in</h1><input type=password>',browserSession:{getPage:async()=>page},outputDir:root});
        assert.equal(result.status,'AUTHENTICATION_REQUIRED');
        const app=repo.getApplication('app_fixture_native');const cp=JSON.parse(app.execution_metadata_json).humanCheckpoint;
        assert.equal(app.portal_type,'wellfound');assert.equal(cp.submitAttempted,false);assert.equal(cp.resumeVersionId,'rv-fixture-native');
        assert.equal(cp.resumeDigest.toLowerCase(),resume.file_hash.toLowerCase());
        if(cp.screenshotPath && cp.screenshotPath.includes('app_fixture_native_human')) rmSync(cp.screenshotPath,{force:true});
    });
    await test('missing employer URL pauses and an application-scoped answer resumes to review', async () => {
        const repo=await import('./db/repo.mjs');const {runApplicationWorkflow,resumeApplicationWorkflow}=await import('./application/apply.mjs');
        const {recordUserAnswer}=await import('./application/autofill/answer-mapper.mjs');
        const id='app_fixture_outbound';const target='https://job-boards.greenhouse.io/fixture/jobs/123';
        repo.upsertJobPosting({id:'job_fixture_outbound',company_id:'company-fixture-native',title:'Junior Frontend Engineer',job_url:'https://himalayas.app/jobs/fixture-outbound',source:'himalayas',status:'active',location:'India',description:'React frontend engineering'});
        repo.insertJobEvaluationRun({job_id:'job_fixture_outbound',eval_version:'fixture',tier1_passed:1,tier2_eligibility:'PASS',tier2_gates_json:'[]',tier3_match_score:0.9,recommendation:'APPLY'});
        repo.insertResumeVersion({...resume,id:'rv-fixture-outbound',job_id:'job_fixture_outbound'});
        repo.upsertApplication({id,job_id:'job_fixture_outbound',company_id:'company-fixture-native',state:'NOT_STARTED',resume_version_id:'rv-fixture-outbound'});
        await page.route(target,route=>route.fulfill({contentType:'text/html',body:'<form><label for=full_name>Name</label><input id=full_name name=full_name required><label for=email>Email</label><input id=email name=email type=email required><label for=resume>Resume</label><input id=resume type=file required><button type=submit>Submit application</button></form>'}));
        const session={getPage:async()=>page,navigate:url=>page.goto(url)};
        await page.goto('https://himalayas.app/jobs/fixture-outbound');
        const paused=await runApplicationWorkflow('job_fixture_outbound',{browserSession:session,htmlContent:'<h1>Listing without an employer link</h1>',dryRun:true,logger:()=>{},outputDir:root});
        assert.equal(paused.status,'NEEDS_USER_INPUT');assert.equal(JSON.parse(repo.getApplication(id).execution_metadata_json).pendingQuestions[0].key,'employer_application_url');
        recordUserAnswer({applicationId:id,questionKey:'employer_application_url',answerValue:target,isGlobal:true});
        assert.equal(getDb().prepare("SELECT COUNT(*) AS n FROM candidate_answers WHERE question_key='employer_application_url'").get().n,0);
        const ready=await resumeApplicationWorkflow(id,{browserSession:session,dryRun:true,logger:()=>{},outputDir:root,reviewPacketsDir:root,screenshotsDir:root});
        assert.equal(ready.status,'READY_FOR_REVIEW');assert.equal(repo.getApplication(id).portal_url,target);
        assert.equal(await page.locator('input[type=file]').evaluate(el=>el.files.length),1);
        const screenshot=resolve('output/screenshots/app_fixture_outbound_human.png');if(existsSync(screenshot))rmSync(screenshot);
    });
    await test('Hirist routes only its actual hostnames to the native inspection adapter', async () => {
        for (const url of ['https://www.hirist.com/j/fixture-12345','https://hirist.tech/j/fixture-12345'])
            assert.equal((await detectApplicationPortal(url)).type,'hirist');
        assert.equal((await detectApplicationPortal('https://hirist.com.evil.example/j/fixture')).type,'generic');
    });
    await test('Hirist login wall stops without an Apply click', async () => {
        await page.setContent('<h1>Sign in</h1><input type=password><button data-track="apply-job" type=button>Apply</button>');
        assert.equal((await getAdapterForPortal('hirist').prepareForm(page)).status,'AUTHENTICATION_REQUIRED');
    });
    await test('Hirist account-based AJAX Apply is never clicked without a verified application form', async () => {
        await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><button type=button data-track="apply-job" onclick="window.applyClicks++">Apply</button><script>window.applyClicks=0</script>');
        const adapter=getAdapterForPortal('hirist');const readiness=await adapter.prepareForm(page);
        assert.equal(readiness.status,'NEEDS_USER_INPUT');assert.equal(readiness.observed.applyButtons,1);
        assert.equal(await page.evaluate(()=>window.applyClicks),0);assert.equal(await adapter.findSubmitButton(page),null);
        assert.equal((await adapter.handleNextStep(page)).clicked,false);assert.equal((await adapter.validateForm(page)).valid,false);
    });
    await test('Hirist unverified modal cannot replace an account resume even with a valid registered PDF', async () => {
        await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><div role=dialog><form><input type=file id=resume onchange="window.uploads++"><button type=submit>Apply</button></form></div><script>window.uploads=0</script>');
        const adapter=getAdapterForPortal('hirist');assert.equal((await adapter.prepareForm(page)).status,'NEEDS_USER_INPUT');
        assert.equal((await adapter.attachResume(page,{resumeVersion:resume})).success,false);
        assert.equal(await page.locator('#resume').evaluate(el=>el.files.length),0);assert.equal(await page.evaluate(()=>window.uploads),0);
    });
    await test('Hirist challenge stops before inspecting or clicking application controls', async () => {
        await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><iframe src="https://challenges.cloudflare.com/widget"></iframe>');
        const result=await getAdapterForPortal('hirist').prepareForm(page);assert(result.blocked);assert.equal(result.status,'CAPTCHA');
    });
    await test('Hirist DOM inspection failure fails closed', async () => {
        const result=await getAdapterForPortal('hirist').prepareForm({evaluate:async()=>{throw Error('Execution context was destroyed');}});
        assert(result.blocked);assert.equal(result.status,'UNABLE_TO_VERIFY');
    });
    await test('Hirist resume replaces the obsolete external-URL pause with a native-flow checkpoint', async () => {
        const repo=await import('./db/repo.mjs');const {runApplicationWorkflow,resumeApplicationWorkflow}=await import('./application/apply.mjs');
        const id='app_fixture_hirist';const url='https://www.hirist.com/j/fixture-12345';
        repo.upsertJobPosting({id:'job_fixture_hirist',company_id:'company-fixture-native',title:'Junior Frontend Engineer',job_url:url,source:'hirist',status:'active',location:'India',description:'React frontend engineering'});
        repo.insertJobEvaluationRun({job_id:'job_fixture_hirist',eval_version:'fixture',tier1_passed:1,tier2_eligibility:'PASS',tier2_gates_json:'[]',tier3_match_score:0.9,recommendation:'APPLY'});
        repo.insertResumeVersion({...resume,id:'rv-fixture-hirist',job_id:'job_fixture_hirist'});
        repo.upsertApplication({id,job_id:'job_fixture_hirist',company_id:'company-fixture-native',state:'NOT_STARTED',resume_version_id:'rv-fixture-hirist'});
        await page.goto(url);const session={getPage:async()=>page,navigate:url=>page.goto(url),preserveForHuman:()=>{}};
        const paused=await runApplicationWorkflow('job_fixture_hirist',{browserSession:session,htmlContent:'<div data-testid="header-profile-avatar-container">Account</div><button type=button data-track="apply-job" onclick="window.applyClicks++">Apply</button><script>window.applyClicks=0</script>',dryRun:true,logger:()=>{},outputDir:root});
        assert.equal(paused.status,'NEEDS_USER_INPUT');let app=repo.getApplication(id);const metadata=JSON.parse(app.execution_metadata_json);
        repo.updateApplicationExecution(id,{execution_metadata_json:{...metadata,pendingQuestions:[{key:'employer_application_url',required:true,status:'pending'}]}});
        const resumed=await resumeApplicationWorkflow(id,{browserSession:session,dryRun:true,logger:()=>{},outputDir:root});
        assert.equal(resumed.status,'NEEDS_USER_INPUT');app=repo.getApplication(id);const after=JSON.parse(app.execution_metadata_json);
        assert.equal(app.portal_type,'hirist');assert.equal(app.portal_url,url);assert.equal(after.pendingQuestions.length,0);
        assert.equal(after.humanCheckpoint.submitAttempted,false);assert.equal(after.humanCheckpoint.resumeVersionId,'rv-fixture-hirist');
        assert.equal(await page.evaluate(()=>window.applyClicks),0);
        if(after.humanCheckpoint.screenshotPath)rmSync(after.humanCheckpoint.screenshotPath,{force:true});
    });
    const repo = await import('./db/repo.mjs');
    const {DEFAULT_STANDING_POLICY,evaluateStandingAuthorization} = await import('./application/submission/standing-policy.mjs');
    const {getApprovedProfileResume,verifyProfileResume,resolveApplicationResume} = await import('./application/documents/profile-resume.mjs');
    const {hashHiristProfileSnapshot} = await import('./application/adapters/hirist-apply.mjs');
    const profileFields={accountEmail:'jordan@example.test',noticePeriod:'15 days',currentCTC:'4.5 LPA'};
    const profileSnapshotSha256=hashHiristProfileSnapshot(profileFields);
    const profilePolicy={...DEFAULT_STANDING_POLICY,auto_submit_enabled:true,profile_resume_mode:true,
        profile_resume_portals:['hirist'],permitted_sources:['hirist'],profile_resume_approvals:{hirist:{
            approved_at:new Date().toISOString(),account_email:profileFields.accountEmail,resume_version_id:'rv-fixture-profile',
            sha256:resume.file_hash.toLowerCase(),profile_snapshot_sha256:profileSnapshotSha256}}};
    const profileInspector=async()=>({...profileFields,profileSnapshotSha256,filename:'Fixture_Profile.pdf',bytes:readFileSync(resume.file_path)});
    repo.insertResumeVersion({...resume,id:'rv-fixture-profile',job_id:null});
    const profileResume=repo.getResumeVersion('rv-fixture-profile');
    const profileJob={id:'job_fixture_profile',company_id:'company-fixture-native',title:'Junior Frontend Engineer',
        job_url:'https://www.hirist.com/j/fixture-24680',source:'hirist',source_job_id:'hirist_24680',status:'active',location:'India',description:'React frontend engineering'};
    const profileAdapter=()=>getAdapterForPortal('hirist',{job:profileJob,resumeVersion:profileResume,
        profileResumePolicy:profilePolicy,profileResumeInspector:profileInspector});
    await test('profile-resume mode is disabled by default and cannot be enabled for an ATS',async()=>{
        assert.equal(DEFAULT_STANDING_POLICY.profile_resume_mode,false);
        assert.equal(getApprovedProfileResume('hirist',DEFAULT_STANDING_POLICY),null);
        assert.equal(getApprovedProfileResume('greenhouse',{...profilePolicy,profile_resume_portals:['greenhouse']}),null);
    });
    await test('profile resume requires explicit registered document and account approval',async()=>{
        assert.throws(()=>getApprovedProfileResume('hirist',{...profilePolicy,profile_resume_approvals:{}}),/explicit/);
        const approval=profilePolicy.profile_resume_approvals.hirist;
        assert.throws(()=>getApprovedProfileResume('hirist',{...profilePolicy,profile_resume_approvals:{hirist:{...approval,sha256:'0'.repeat(64)}}}),/registered PDF digest/);
    });
    await test('fresh profile proof verifies actual downloaded bytes and saved account values',async()=>{
        await page.goto(profileJob.job_url);await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><button data-track="apply-job" type=button>Apply</button>');
        const adapter=profileAdapter();assert.equal((await adapter.prepareForm(page)).status,'CLEAR');
        const result=await resolveApplicationResume(page,adapter,profileResume,profileResume.file_path,profilePolicy);
        assert.equal(result.success,false);assert.equal(result.profileResumeVerified,true);
        assert.equal(result.profileResume.sha256,resume.file_hash.toLowerCase());assert.equal((await adapter.validateForm(page)).valid,true);
        assert(await adapter.findSubmitButton(page));
    });
    await test('profile resume rejects changed remote bytes or changed notice/CTC snapshot',async()=>{
        const changed=profileAdapter();changed.options.profileResumeInspector=async()=>({...await profileInspector(),bytes:Buffer.from('not the approved resume')});
        await assert.rejects(()=>verifyProfileResume(page,changed,profileResume,profilePolicy),/differs/);
        changed.options.profileResumeInspector=async()=>({...await profileInspector(),profileSnapshotSha256:'0'.repeat(64)});
        await assert.rejects(()=>verifyProfileResume(page,changed,profileResume,profilePolicy),/saved notice\/CTC/);
    });
    await test('an upload control cannot be skipped using profile-resume mode',async()=>{
        await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><input type=file>');
        await assert.rejects(()=>verifyProfileResume(page,profileAdapter(),profileResume,profilePolicy),/upload control exists/);
        const result=await resolveApplicationResume(page,getAdapterForPortal('greenhouse'),profileResume,profileResume.file_path,profilePolicy);
        assert.equal(result.profileResumeVerified,undefined);assert.equal(result.success,false);
        const perJob=await resolveApplicationResume(page,getAdapterForPortal('greenhouse'),resume,resume.file_path,profilePolicy);
        assert.equal(perJob.success,true);assert.equal(perJob.profileResumeVerified,undefined);
    });
    let stagedProfile;
    await test('profile-resume workflow stages without claiming a per-job upload',async()=>{
        const {runApplicationWorkflow}=await import('./application/apply.mjs');
        repo.upsertJobPosting(profileJob);
        repo.insertJobEvaluationRun({job_id:profileJob.id,eval_version:'fixture',tier1_passed:1,tier2_eligibility:'PASS',tier2_gates_json:'[]',tier3_match_score:0.9,recommendation:'APPLY'});
        repo.upsertApplication({id:'app_fixture_profile',job_id:profileJob.id,company_id:'company-fixture-native',state:'NOT_STARTED',score:0.9,resume_version_id:profileResume.id});
        await page.goto(profileJob.job_url);
        const html='<div data-testid="header-profile-avatar-container">Account</div><button data-track="apply-job" type=button onclick="window.profileClicks++;history.pushState(null,\'\',\'/job/applied?jobId=24680\');document.body.innerHTML=\'<div data-testid=header-profile-avatar-container>Account</div><p>Your application has been submitted successfully!</p>\'">Apply</button><script>window.profileClicks=0</script>';
        const result=await runApplicationWorkflow(profileJob.id,{dryRun:true,logger:()=>{},browserSession:{getPage:async()=>page,navigate:url=>page.goto(url)},
            htmlContent:html,profileResumePolicy:profilePolicy,profileResumeInspector:profileInspector,outputDir:root,reviewPacketsDir:root,screenshotsDir:root});
        assert.equal(result.status,'READY_FOR_REVIEW');stagedProfile=repo.getApplication('app_fixture_profile');
        const meta=JSON.parse(stagedProfile.execution_metadata_json);assert.equal(meta.resumeAttached,false);assert.equal(meta.profileResumeUsed,true);
        assert.equal(meta.profileResume.resumeVersionId,profileResume.id);assert.equal(await page.evaluate(()=>window.profileClicks),0);
        const packet=JSON.parse(readFileSync(join(root,'app_fixture_profile.json'),'utf8'));
        assert.equal(packet.resume.mode,'profile_resume');assert.equal(packet.resume.profileProof.sha256,resume.file_hash.toLowerCase());
    });
    await test('standing policy rejects a profile flag without matching portal document approval',async()=>{
        const evaluate=policyOverrides=>evaluateStandingAuthorization({application:stagedProfile,job:profileJob,policyOverrides});
        const allowed=evaluate(profilePolicy);assert.equal(allowed.authorized,true,allowed.reason);
        assert.equal(evaluate({...profilePolicy,profile_resume_mode:false}).authorized,false);
        assert.equal(evaluate({...profilePolicy,profile_resume_approvals:{}}).authorized,false);
        assert.equal(evaluate({...profilePolicy,profile_resume_portals:['cutshort']}).authorized,false);
    });
    await test('authorized profile mock submission confirms once and retains actual document proof',async()=>{
        const {computeApplicationPayloadDigest}=await import('./application/submission/policy.mjs');
        const {submitApplication}=await import('./application/submission/submit.mjs');
        const authId=repo.createSubmissionAuthorization({scope:'single',application_id:stagedProfile.id,max_applications:1,authorized_by:'fixture-user',
            packet_hash:digest(stagedProfile.review_packet_path),resume_version_id:profileResume.id,payload_digest:computeApplicationPayloadDigest(stagedProfile)});
        const adapter=profileAdapter();await verifyProfileResume(page,adapter,profileResume,profilePolicy);
        const auth=repo.getValidSubmissionAuthorization(stagedProfile.id,stagedProfile.company_id);
        adapter.options.profileResumeInspector=async()=>({...await profileInspector(),bytes:Buffer.from('changed portal resume')});
        await assert.rejects(()=>submitApplication(page,{application:stagedProfile,job:profileJob,adapter,authorization:auth,validationResult:{valid:true}}),/differs/);
        assert.equal(getDb().prepare('SELECT used_count FROM submission_authorizations WHERE id=?').get(authId).used_count,0);
        assert.equal(await page.evaluate(()=>window.profileClicks),0);
        adapter.options.profileResumeInspector=profileInspector;
        const result=await submitApplication(page,{application:stagedProfile,job:profileJob,adapter,authorization:auth,validationResult:{valid:true}});
        assert.equal(result.status,'CONFIRMED');assert.equal(repo.getApplication(stagedProfile.id).recruitment_outcome,'APPLIED');
        assert.equal(await page.evaluate(()=>window.profileClicks),1);assert.equal(repo.useSubmissionAuthorization(authId),false);
        assert.equal(JSON.parse(repo.getApplication(stagedProfile.id).execution_metadata_json).profileResume.sha256,resume.file_hash.toLowerCase());
        for(const path of [result.receiptScreenshotPath,resolve('output/screenshots/app_fixture_profile_human.png')])if(path&&existsSync(path))rmSync(path,{force:true});
    });
    await test('Hirist confirmation cannot use an unrelated job receipt or generic Applied text',async()=>{
        const adapter=profileAdapter();await page.goto('https://www.hirist.com/job/applied?jobId=99999');
        await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><p>Your application has been submitted successfully!</p>');
        assert.equal(await adapter.detectConfirmation(page),null);
        assert.equal((await confirmSubmission(page,adapter,{timeoutMs:100,outputDir:root})).status,'UNCERTAIN_OUTCOME');
        await page.goto(profileJob.job_url);await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><aside>Other job: Applied</aside><button data-track="apply-job">Apply</button>');
        assert.equal(await adapter.detectConfirmation(page),null);
    });
    await test('already-applied reconciliation is job-scoped, idempotent and does not invent a submitted PDF',async()=>{
        const {reconcileObservedApplication}=await import('./application/submission/reconcile-outcome.mjs');
        const {resumeApplicationWorkflow}=await import('./application/apply.mjs');
        const id='app_fixture_hirist';const url='https://www.hirist.com/j/fixture-12345';await page.goto(url);
        const existingMetadata=JSON.parse(repo.getApplication(id).execution_metadata_json);
        repo.updateApplicationExecution(id,{execution_metadata_json:{...existingMetadata,profileResumeUsed:true,profileResume:{verified:true,sha256:resume.file_hash.toLowerCase()}}});
        await page.setContent('<div data-testid="header-profile-avatar-container">Account</div><button data-track="apply-job" type=button disabled>Applied</button>');
        const adapter=getAdapterForPortal('hirist',{job:repo.getJob('job_fixture_hirist')});const confirmation=await adapter.detectConfirmation(page);
        assert(confirmation);const screenshot=join(root,'external-applied.png');await page.screenshot({path:screenshot});
        assert.throws(()=>reconcileObservedApplication(id,{...confirmation,jobId:'99999'},screenshot),/exact Hirist job/);
        const result=await resumeApplicationWorkflow(id,{dryRun:true,logger:()=>{},browserSession:{getPage:async()=>page,preserveForHuman:()=>{}},outputDir:root});
        assert.equal(result.status,'CONFIRMED');const app=repo.getApplication(id);assert.equal(app.resume_version_id,null);
        assert.equal(app.submitted_at,null);assert.equal(app.recruitment_outcome,'APPLIED');
        const meta=JSON.parse(app.execution_metadata_json);assert.equal(meta.generatedResumeVersionId,'rv-fixture-hirist');assert.equal(meta.submittedDocument.status,'UNVERIFIED');
        assert.equal(meta.profileResumeUsed,null);assert.equal(meta.profileResume,null);assert(meta.stagedProfileResume);
        assert.equal(reconcileObservedApplication(id,confirmation,screenshot).alreadyConfirmed,true);
        const path=resolve('output/screenshots/app_fixture_hirist_observed_applied.png');if(existsSync(path))rmSync(path,{force:true});
    });
    await test('profile-resume mode still pauses on an unanswered required screening question',async()=>{
        const {runApplicationWorkflow}=await import('./application/apply.mjs');
        const job={...profileJob,id:'job_fixture_profile_question',job_url:'https://www.hirist.com/j/fixture-24681',source_job_id:'hirist_24681'};
        repo.upsertJobPosting(job);repo.insertJobEvaluationRun({job_id:job.id,eval_version:'fixture',tier1_passed:1,tier2_eligibility:'PASS',tier2_gates_json:'[]',tier3_match_score:0.9,recommendation:'APPLY'});
        repo.upsertApplication({id:'app_fixture_profile_question',job_id:job.id,company_id:job.company_id,state:'NOT_STARTED',score:0.9,resume_version_id:profileResume.id});
        await page.goto(job.job_url);
        const result=await runApplicationWorkflow(job.id,{dryRun:true,logger:()=>{},browserSession:{getPage:async()=>page,navigate:url=>page.goto(url)},
            htmlContent:'<div data-testid="header-profile-avatar-container">Account</div><form><label for=bespoke_response>Enter the recruitment team private reference phrase</label><textarea required id=bespoke_response name=bespoke_response></textarea></form><button data-track="apply-job" type=button onclick="window.questionClicks++">Apply</button><script>window.questionClicks=0</script>',
            profileResumePolicy:profilePolicy,profileResumeInspector:profileInspector,outputDir:root,reviewPacketsDir:root,screenshotsDir:root});
        assert.equal(result.status,'NEEDS_USER_INPUT');assert.equal(await page.evaluate(()=>window.questionClicks),0);
        assert(JSON.parse(repo.getApplication('app_fixture_profile_question').execution_metadata_json).pendingQuestions.some(q=>q.required));
    });
    await test('profile inspection stops on an existing Hirist challenge before opening another tab',async()=>{
        await page.goto(profileJob.job_url);await page.setContent('<iframe src="https://challenges.cloudflare.com/widget"></iframe>');
        const count=context.pages().length;
        const adapter=getAdapterForPortal('hirist',{job:profileJob,resumeVersion:profileResume,profileResumePolicy:profilePolicy});
        await assert.rejects(()=>adapter.inspectProfileResume(page),/blocked \(CAPTCHA\)/);
        assert.equal(context.pages().length,count);
    });
    await test('Hirist waits for nonzero resume metadata instead of clicking Download (0 Bytes)',async()=>{
        const {waitForHiristResumeDownload}=await import('./application/adapters/hirist-apply.mjs');
        await page.setContent('<label>Download (0 Bytes)</label><script>setTimeout(()=>document.querySelector("label").innerText="Download (188.38 KB)",150)</script>');
        await waitForHiristResumeDownload(page,1000);
        assert.equal(await page.locator('label').innerText(),'Download (188.38 KB)');
    });
    await test('Hirist zero-byte document metadata times out without any download click',async()=>{
        const {waitForHiristResumeDownload}=await import('./application/adapters/hirist-apply.mjs');
        await page.setContent('<label onclick="window.downloadClicks++">Download (0 Bytes)</label><script>window.downloadClicks=0</script>');
        await assert.rejects(()=>waitForHiristResumeDownload(page,100),/Timeout/);
        assert.equal(await page.evaluate(()=>window.downloadClicks),0);
    });
    assert.equal(digest(canonical),before); assert.equal(digest(tracker),trackerBefore);
    console.log(`${passed} PASSED, 0 FAILED; canonical DB and tracker SHA-256 unchanged`);
} finally { await context.close(); closeDb(); rmSync(root,{recursive:true,force:true}); }
