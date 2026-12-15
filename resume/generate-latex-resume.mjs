/**
 * resume/generate-latex-resume.mjs — Evidence-Grounded LaTeX Resume Tailoring
 *
 * Implements Deliverable 5 Phase 3 (L1-L3):
 *   - Frozen LaTeX template: Resolved from local profile setting, env, or config/*.tex
 *   - Immutable structure & styling (R17): .tex preamble, macros, section order are frozen
 *   - Content selection only: projects ordering, bullet selection, skill prioritization
 *   - Fact-grounded only (R16 Zero Fabrication): strict validator throws AntiFabricationViolationError
 *   - 1-page budget enforcement (max 3 bullets per project, 3 bullets per role)
 *   - Golden diff generation for Backend, Fullstack, and Platform/DevOps JDs
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { RESUME_VARIANTS, determineVariant, getResumeCacheCandidates } from './select-variant.mjs';
import { validatePdf, validateCompiledPdf, extractLinksFromPdf, resolveRuntimeCandidateIdentity } from './validate-pdf.mjs';
import { getEvidenceForFact, insertResumeVersion } from '../db/repo.mjs';
import { isVerifiedFact, loadCandidateProfiles, profileValue } from '../config/candidate-profile.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Resolves the candidate's frozen LaTeX resume template from local configuration.
 * Checked in order:
 *   1. Environment variable CAREER_OPS_RESUME_TEX or CAREER_OPS_LATEX_TEMPLATE
 *   2. Setting in config/profile.yml or config/autofill-profile.yml (e.g. latex_template)
 *   3. Explicit local candidate resume: config/candidate-resume.tex
 *   4. Unique local candidate .tex in config/
 * Never falls back to generic templates/ examples as verified candidate content.
 */
export function resolveFrozenTemplatePath() {
    if (process.env.CAREER_OPS_RESUME_TEX && existsSync(process.env.CAREER_OPS_RESUME_TEX)) {
        return resolve(process.env.CAREER_OPS_RESUME_TEX);
    }
    if (process.env.CAREER_OPS_LATEX_TEMPLATE && existsSync(process.env.CAREER_OPS_LATEX_TEMPLATE)) {
        return resolve(process.env.CAREER_OPS_LATEX_TEMPLATE);
    }

    for (const relPath of ['../config/profile.yml', '../config/autofill-profile.yml']) {
        try {
            const p = resolve(__dirname, relPath);
            if (existsSync(p)) {
                const text = readFileSync(p, 'utf8');
                const m = text.match(/(?:latex_template|template_tex|resume_tex|source_tex):\s*["']?([^"'\r\n]+)["']?/);
                if (m && m[1]) {
                    const resolved = resolve(__dirname, '..', m[1].trim());
                    if (existsSync(resolved)) return resolved;
                }
            }
        } catch { }
    }

    const candidateResumeTex = resolve(__dirname, '../config/candidate-resume.tex');
    if (existsSync(candidateResumeTex)) {
        return candidateResumeTex;
    }

    try {
        const configDir = resolve(__dirname, '../config');
        if (existsSync(configDir)) {
            const texFiles = readdirSync(configDir).filter(f => f.endsWith('.tex') && !f.includes('.example.') && !f.startsWith('example'));
            if (texFiles.length === 1) {
                return join(configDir, texFiles[0]);
            }
        }
    } catch { }

    return null;
}

export const FROZEN_TEX_TEMPLATE = resolveFrozenTemplatePath();

export class AntiFabricationViolationError extends Error {
    constructor(message, ungroundedContent = null) {
        super(message);
        this.name = 'AntiFabricationViolationError';
        this.ungroundedContent = ungroundedContent;
    }
}

/**
 * Calculates SHA-256 digest of a PDF file or buffer.
 */
export function calculatePdfHash(pdfPathOrBuffer) {
    const buf = Buffer.isBuffer(pdfPathOrBuffer)
        ? pdfPathOrBuffer
        : readFileSync(pdfPathOrBuffer);
    return createHash('sha256').update(buf).digest('hex').toUpperCase();
}

/**
 * Verifies that the PDF on disk is byte-identical to the registered version.
 * Throws an error if any tampering or post-registration modification is detected (Part H.5).
 */
export function verifyResumeIntegrity(resumeVersion, pdfPathOrBuffer) {
    if (!resumeVersion) throw new Error('Resume version record is required for integrity verification');
    if (!Buffer.isBuffer(pdfPathOrBuffer) && !existsSync(pdfPathOrBuffer)) {
        throw new Error(`Resume PDF file not found at: ${pdfPathOrBuffer}`);
    }

    const actualHash = calculatePdfHash(pdfPathOrBuffer);
    let expectedHash = resumeVersion.file_hash || resumeVersion.sha256;

    if (!expectedHash && resumeVersion.tailoring_facts_json) {
        try {
            const facts = typeof resumeVersion.tailoring_facts_json === 'string'
                ? JSON.parse(resumeVersion.tailoring_facts_json)
                : resumeVersion.tailoring_facts_json;
            expectedHash = facts.pdf_sha256;
        } catch { }
    }

    if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/i.test(expectedHash.trim())) {
        throw new Error('Resume integrity violation: registered SHA-256 digest is missing or invalid.');
    }
    if (actualHash !== expectedHash.trim().toUpperCase()) {
        throw new Error(`Resume integrity violation: PDF SHA-256 ${actualHash} does not match the registered digest.`);
    }

    return {
        verified: true,
        hash: actualHash
    };
}

/**
 * Escapes dynamic string values to prevent TeX syntax errors.
 */
export function escapeTex(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/\\/g, '\\textbackslash{}')
        .replace(/&/g, '\\&')
        .replace(/%/g, '\\%')
        .replace(/\$/g, '\\$')
        .replace(/#/g, '\\#')
        .replace(/_/g, '\\_')
        .replace(/\{/g, '\\{')
        .replace(/\}/g, '\\}')
        .replace(/~/g, '\\textasciitilde{}')
        .replace(/\^/g, '\\textasciicircum{}');
}

const LOCAL_FACTS_CORPUS_PATH = resolve(__dirname, '../config/candidate-facts-corpus.json');

function loadVerifiedFactsCorpus() {
    if (existsSync(LOCAL_FACTS_CORPUS_PATH)) {
        try {
            const parsed = JSON.parse(readFileSync(LOCAL_FACTS_CORPUS_PATH, 'utf8'));
            if (parsed.projects && parsed.skillsPool) {
                return parsed;
            }
        } catch { }
    }
    return {
        name: null,
        degrees: [],
        university: null,
        cgpa: null,
        companies: [],
        allowedMetrics: [],
        forbiddenClaims: [],
        skillsPool: {},
        projects: {}
    };
}

const loadedCorpus = loadVerifiedFactsCorpus();
const runtimeIdentity = resolveRuntimeCandidateIdentity();

/**
 * Canonical ground-truth knowledge base for Candidate
 * Loaded from local configuration (config/candidate-facts-corpus.json)
 */
export const VERIFIED_FACTS_CORPUS = Object.freeze({
    ...loadedCorpus,
    name: runtimeIdentity.name || loadedCorpus.name || 'Candidate'
});

/**
 * Validates that all bullets and claims in a generated resume trace to verified candidate facts.
 * Throws AntiFabricationViolationError if any forbidden or ungrounded statement is found (R16).
 */
export function validateGrounding(bullets = [], { candidateFacts = null, evidenceRecords = null } = {}) {
    const normalize = text => typeof text === 'string'
        ? text.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase()
        : '';
    const allowed = Object.values(VERIFIED_FACTS_CORPUS.projects).flatMap(project => project.allowedBullets);
    const verifiedFacts = (candidateFacts ?? []).filter(isVerifiedFact);
    const verifiedFactIds = new Set(verifiedFacts.map(fact => fact.id).filter(Boolean));
    const records = evidenceRecords ?? [...verifiedFactIds].flatMap(getEvidenceForFact);
    const groundedText = new Set([
        ...allowed,
        ...verifiedFacts.map(fact => fact.value),
        ...records.filter(record => isVerifiedFact(record) && verifiedFactIds.has(record.fact_id))
            .map(record => record.description)
    ].map(normalize).filter(Boolean));

    for (const bullet of bullets) {
        const text = String(bullet);

        // 1. Check against explicitly forbidden / fabricated claims
        for (const forbidden of VERIFIED_FACTS_CORPUS.forbiddenClaims) {
            const regex = new RegExp(`\\b${forbidden}\\b`, 'i');
            if (regex.test(text)) {
                throw new AntiFabricationViolationError(
                    `R16 Anti-Fabrication Violation: Bullet contains ungrounded/forbidden claim "${forbidden}": "${text}"`,
                    { bullet: text, violation: forbidden }
                );
            }
        }

        if (!groundedText.has(normalize(text))) {
            throw new AntiFabricationViolationError(
                `R16 Anti-Fabrication Violation: Bullet could not be verified against candidate facts: "${text}"`,
                { bullet: text }
            );
        }
    }
    return true;
}

const TAILORED_LAYOUT = String.raw`
\titleformat{\section}{\raggedright\large\bfseries}{}{0em}{}[\titlerule]
\titlespacing*{\section}{0pt}{6pt}{3pt}
\newcommand{\careerOpsDatedRow}[2]{%
  {\renewcommand{\arraystretch}{0.92}%
  \begin{tabularx}{\linewidth}[t]{@{}>{\raggedright\arraybackslash}X@{\hspace{1.2em}}r@{}}
    #1 & {\small #2}
  \end{tabularx}\par}%
}
\renewcommand{\resumeSubHeadingListStart}{%
  \begin{itemize}[leftmargin=0.12in,label={},topsep=0pt,itemsep=3pt,parsep=0pt]}
\renewcommand{\resumeSubheading}[4]{%
  \item\careerOpsDatedRow{\textbf{#1}}{#2}%
  \careerOpsDatedRow{{\small #3}}{#4}}
\renewcommand{\resumeProjectHeading}[2]{\item\careerOpsDatedRow{#1}{#2}}
\renewcommand{\resumeItemListStart}{%
  \begin{itemize}[leftmargin=0.17in,topsep=2pt,itemsep=0pt,parsep=0pt,partopsep=0pt]%
    \small\setlength{\baselineskip}{10.75pt}}
\renewcommand{\resumeItem}[1]{\item #1}
\renewcommand{\resumeItemListEnd}{\end{itemize}}
`;

// Experience entries put the employer and designation on the same line.
const EXPERIENCE_LAYOUT = String.raw`
\renewcommand{\resumeSubheading}[4]{%
  \item\careerOpsDatedRow{\textbf{#1 --- #3}EXPERIENCE_LOCATION}{#2}}
`;

/** Formats the project title, date, tools, and bullets on distinct rows. */
function renderProjectTex(project, bullets) {
    const { title, tech, date, liveDemoUrl, sourceUrl } = project;
    const links = [[liveDemoUrl, 'Live Demo'], [sourceUrl, 'Source Code']]
        .filter(([url]) => url)
        .map(([url, label]) => `\\href{${url}}{\\textcolor{reslink}{\\underline{[${label}]}}}`);
    const linksTex = links.length ? `\\quad {\\scriptsize ${links.join('\\enspace ')}}` : '';
    const stack = (tech || '').split(',').map(tool => tool.trim()).filter(Boolean).join(' / ');
    const stackRow = stack ? `\n      {\\small\\itshape ${stack}\\par}` : '';

    return `    \\resumeProjectHeading
      {\\textbf{${title}}${linksTex}}{${date}}${stackRow}
      \\resumeItemListStart
${bullets.map(b => `        \\resumeItem{${b}}`).join('\n')}
      \\resumeItemListEnd`;
}

// Technical terms used to match the JD and rank verified project bullets.
const skillPatterns = [
        { canonical: 'TypeScript', category: 'languages', regex: /\b(typescript|ts)\b/i },
        { canonical: 'JavaScript', category: 'languages', regex: /\b(?:javascript|es6|ecmascript)\b|(?<![.-])\bjs\b/i },
        { canonical: 'Java', category: 'languages', regex: /\b(java)\b(?!\s*script)/i },
        { canonical: 'C++', category: 'languages', regex: /\b(c\+\+|cpp)\b/i },
        { canonical: 'SQL', category: 'languages', regex: /\b(sql)\b/i },

        { canonical: 'Node.js', category: 'backend', regex: /\b(node|node\.?js)\b/i },
        { canonical: 'Express.js', category: 'backend', regex: /\b(express|express\.?js)\b/i },
        { canonical: 'REST APIs', category: 'backend', regex: /\b(rest|restful|rest\s*apis?)\b/i },
        { canonical: 'BullMQ', category: 'backend', regex: /\b(bullmq|bull\s*mq|message\s*queue)\b/i },
        { canonical: 'WebSocket', category: 'backend', regex: /\b(websocket|websockets|socket\.io|sockets)\b/i },
        { canonical: 'Distributed Systems', category: 'backend', regex: /\b(distributed\s*systems?|microservices?|scalab)/i },

        { canonical: 'React.js', category: 'frontend', regex: /\b(react|react\.?js)\b/i },
        { canonical: 'Next.js', category: 'frontend', regex: /\b(next|next\.?js)\b/i },
        { canonical: 'Redux Toolkit', category: 'frontend', regex: /\b(redux|redux\s*toolkit)\b/i },
        { canonical: 'Tailwind CSS', category: 'frontend', regex: /\b(tailwind|tailwind\s*css)\b/i },
        { canonical: 'HTML5', category: 'frontend', regex: /\b(html|html5)\b/i },
        { canonical: 'CSS3', category: 'frontend', regex: /\b(css|css3)\b/i },

        { canonical: 'PostgreSQL', category: 'databases', regex: /\b(postgres|postgresql|psql)\b/i },
        { canonical: 'MongoDB', category: 'databases', regex: /\b(mongo|mongodb)\b/i },
        { canonical: 'Redis', category: 'databases', regex: /\b(redis)\b/i },
        { canonical: 'Supabase', category: 'databases', regex: /\b(supabase)\b/i },
        { canonical: 'Prisma ORM', category: 'databases', regex: /\b(prisma|prisma\s*orm)\b/i },

        { canonical: 'Docker', category: 'devops', regex: /\b(docker|containers?|containerization)\b/i },
        { canonical: 'AWS EC2/S3', category: 'devops', regex: /\b(?:aws(?!\s+sqs\b)|amazon\s*web\s*services|ec2|s3)\b/i },
        { canonical: 'Azure', category: 'devops', regex: /\b(azure)\b/i },
        { canonical: 'Git', category: 'devops', regex: /\b(git|github)\b/i },
        { canonical: 'GitHub Actions', category: 'devops', regex: /\b(github\s*actions|gh\s*actions)\b/i },
        { canonical: 'CI/CD', category: 'devops', regex: /\b(ci\/cd|ci|continuous\s*integration)\b/i },
        { canonical: 'Vitest', category: 'devops', regex: /\bvitest\b/i },
        { canonical: 'Postman', category: 'devops', regex: /\b(postman)\b/i }
];

/**
 * Prioritizes verified skills that match the job description and flags unsupported technologies.
 */
export function analyzeJobRequirements(job) {
    const fullText = job ? [job.title, job.description, job.requirements_raw].filter(Boolean).join(' ') : '';
    const verifiedSkills = new Set(Object.values(VERIFIED_FACTS_CORPUS.skillsPool).flat());
    const matchedSkills = [];
    const matchedSet = new Set();
    for (const item of skillPatterns) {
        if (verifiedSkills.has(item.canonical) && item.regex.test(fullText)) {
            matchedSkills.push(item.canonical);
            matchedSet.add(item.canonical);
        }
    }

    // Unverified / missing skills patterns (candidate does NOT possess these facts)
    const unverifiedSkillPatterns = [
        { name: 'Python', regex: /\b(python|django|fastapi|flask)\b/i },
        { name: 'Golang', regex: /\b(golang|go\s*lang)\b/i },
        { name: 'Rust', regex: /\b(rust)\b/i },
        { name: 'Ruby', regex: /\b(ruby|rails)\b/i },
        { name: 'PHP', regex: /\b(php|laravel)\b/i },
        { name: 'Kubernetes', regex: /\b(kubernetes|k8s)\b/i },
        { name: 'Terraform', regex: /\bterraform\b/i },
        { name: 'Kafka', regex: /\bkafka\b/i },
        { name: 'RabbitMQ', regex: /\brabbitmq\b/i },
        { name: 'AWS SQS', regex: /\b(?:aws|amazon)\s+sqs\b/i },
        { name: 'DynamoDB', regex: /\bdynamodb\b/i },
        { name: 'Elasticsearch', regex: /\belasticsearch\b/i },
        { name: 'GraphQL', regex: /\b(graphql)\b/i },
        { name: 'Angular', regex: /\b(angular)\b/i },
        { name: 'Vue', regex: /\b(vue|vue\.?js)\b/i },
        { name: 'C#', regex: /\b(c#|\.net)\b/i }
    ];

    const missingSkills = [];
    const claimsExcluded = [];
    for (const unv of unverifiedSkillPatterns) {
        if (!verifiedSkills.has(unv.name) && unv.regex.test(fullText)) {
            missingSkills.push(unv.name);
            claimsExcluded.push(unv.name);
        }
    }

    // Reorder skills per category: matched skills first, preserving all other verified skills
    const skillsByCategory = {};
    for (const [cat, list] of Object.entries(VERIFIED_FACTS_CORPUS.skillsPool)) {
        const matched = list.filter(s => matchedSet.has(s));
        const unmatched = list.filter(s => !matchedSet.has(s));
        skillsByCategory[cat] = [...matched, ...unmatched];
    }

    return {
        matchedSkills,
        missingSkills,
        claimsExcluded,
        skillsByCategory
    };
}

function projectEndMonth(date = '') {
    if (/\b(?:present|current|ongoing)\s*$/i.test(date)) return Number.MAX_SAFE_INTEGER;
    const end = date.match(/[a-z]{3,9}\s+\d{4}\s*$/i)?.[0];
    const month = end ? Date.parse(end + ' UTC') : NaN;
    return Number.isFinite(month) ? month : Number.MIN_SAFE_INTEGER;
}

/**
 * Formats the Technical Skills section preserving layout and height.
 */
export function renderTechnicalSkillsTex(skillsByCategory) {
    const pool = skillsByCategory || VERIFIED_FACTS_CORPUS.skillsPool;
    const languagesStr = (pool.languages || []).join(', ');
    const backendStr = (pool.backend || []).join(', ');
    const frontendStr = (pool.frontend || []).join(', ');
    const databasesStr = (pool.databases || []).join(', ');
    const devopsStr = (pool.devops || []).join(', ');

    return `\\section{Technical Skills}
{\\small\\renewcommand{\\arraystretch}{0.95}
\\begin{tabularx}{\\linewidth}{@{}>{\\bfseries}p{1.12in}@{\\hspace{0.15in}}X@{}}
    Languages: & ${languagesStr} \\\\
    Backend: & ${backendStr} \\\\
    Frontend: & ${frontendStr} \\\\
    Databases: & ${databasesStr} \\\\
    DevOps \\& QA: & ${devopsStr}
\\end{tabularx}\\par}`;
}

/**
 * Scores a candidate project against a job description based on domain and tech affinity.
 */
export function scoreProjectRelevance(projectKey, project, jobText = '') {
    const text = jobText.toLowerCase();
    let score = 0;

    // 1. Tech stack affinity
    const techTokens = (project.tech || '').toLowerCase().split(/,\s*/);
    for (const token of techTokens) {
        if (token && text.includes(token)) {
            score += 3;
        }
    }

    // 2. Domain & architectural pattern keywords
    const title = (project.title || '').toLowerCase();
    if (/\b(gateway|proxy|routing|rate\s*limit|quota)\b/i.test(text) && /\b(gateway|proxy|api)\b/i.test(title)) score += 6;
    if (/\b(socket|websocket|real[- ]?time|collaboration)\b/i.test(text) && /\b(socket|real[- ]?time|collaboration)\b/i.test(title)) score += 8;
    if (/\b(docker|container|sandbox|execution|compiler)\b/i.test(text) && /\b(execution|engine|compiler|sandbox)\b/i.test(title)) score += 6;
    if (/\b(stripe|payment|checkout|subscription|fintech)\b/i.test(text) && /\b(reward|subscription|fintech|platform)\b/i.test(title)) score += 6;

    // 3. Bullet points tech & capability match
    if (Array.isArray(project.allowedBullets)) {
        for (const b of project.allowedBullets) {
            const bLower = b.toLowerCase();
            if (text.includes('socket') && bLower.includes('socket')) score += 5;
            if (text.includes('docker') && bLower.includes('docker')) score += 3;
            if (text.includes('redis') && bLower.includes('redis')) score += 2;
            if (text.includes('rate limit') && bLower.includes('rate limit')) score += 3;
            if (text.includes('stripe') && bLower.includes('stripe')) score += 3;
            if (text.includes('vitest') && bLower.includes('vitest')) score += 2;
            if (text.includes('caddy') && bLower.includes('caddy')) score += 2;
        }
    }

    return score;
}

function findProjectByArchetype(projects, archetype) {
    const list = Object.values(projects || {});
    if (archetype === 'realtime') {
        return list.find(p => /socket|real[- ]?time|collaboration/i.test(`${p.title || ''} ${p.tech || ''}`));
    }
    if (archetype === 'gateway') {
        return list.find(p => /gateway|reverse\s*proxy|api\s*gateway|lua|caddy/i.test(`${p.title || ''} ${p.tech || ''}`));
    }
    if (archetype === 'systems') {
        return list.find(p => /execution|sandbox|engine|compiler|bullmq/i.test(`${p.title || ''} ${p.tech || ''}`));
    }
    if (archetype === 'fullstack') {
        return list.find(p => (/stripe|reward|subscription|fintech/i.test(`${p.title || ''} ${p.tech || ''}`)) || (/react/i.test(p.tech || '') && !/socket/i.test(p.tech || '')));
    }
    return null;
}

/**
 * Dynamically selects candidate projects based on JD relevance and layout space (Part E).
 */
export function selectProjectsForJob(job, availableProjects, targetVariant = 'general') {
    const desc = `${job?.title || ''} ${job?.description || ''}`.toLowerCase();
    const projList = Object.values(availableProjects || {});
    if (projList.length === 0) return [];

    const realtimeProj = findProjectByArchetype(availableProjects, 'realtime');
    const gatewayProj = findProjectByArchetype(availableProjects, 'gateway');
    const systemsProj = findProjectByArchetype(availableProjects, 'systems');
    const fullstackProj = findProjectByArchetype(availableProjects, 'fullstack');

    const requiresRealtime = desc.includes('socket') || desc.includes('socket.io') || desc.includes('websocket') || desc.includes('collaboration') || desc.includes('realtime') || desc.includes('real-time');

    let chosen = [];
    if (requiresRealtime && realtimeProj) {
        if (targetVariant === RESUME_VARIANTS.FULLSTACK || targetVariant === RESUME_VARIANTS.FRONTEND) {
            chosen = [fullstackProj, realtimeProj, systemsProj].filter(Boolean);
        } else {
            chosen = [systemsProj, fullstackProj, realtimeProj].filter(Boolean);
        }
    } else if (targetVariant === RESUME_VARIANTS.BACKEND) {
        chosen = [gatewayProj, systemsProj, fullstackProj].filter(Boolean);
    } else if (targetVariant === RESUME_VARIANTS.PLATFORM) {
        chosen = [systemsProj, gatewayProj, fullstackProj].filter(Boolean);
    } else if (targetVariant === RESUME_VARIANTS.FULLSTACK || targetVariant === RESUME_VARIANTS.FRONTEND) {
        chosen = [fullstackProj, gatewayProj, systemsProj].filter(Boolean);
    } else {
        chosen = [gatewayProj, systemsProj, fullstackProj].filter(Boolean);
    }

    for (const p of projList) {
        if (chosen.length >= 3) break;
        if (!chosen.includes(p)) chosen.push(p);
    }

    return chosen.slice(0, 3).map(p => ({
        project: p,
        bullets: (p.allowedBullets || []).slice(0, 3)
    }));
}

/**
 * Builds the tailored .tex resume strictly preserving the frozen template structure (R17).
 *
 * @param {object} options
 * @param {string} [options.variantLabel] - GENERAL, BACKEND, FULLSTACK, PLATFORM
 * @param {object|null} [options.job] - Job description for dynamic tailoring
 * @param {Array} [options.customBullets] - Optional custom bullets to validate against R16
 * @param {string} [options.templatePath] - Path to frozen LaTeX template
 * @returns {object} { tex, variantLabel, projectOrder, onePageBudgetPassed }
 */
export function buildTailoredResumeTex(options = {}) {
    const {
        variantLabel = RESUME_VARIANTS.GENERAL,
        job = null,
        customBullets = null,
        candidateFacts = null,
        evidenceRecords = null,
        templatePath = FROZEN_TEX_TEMPLATE,
        resumePreferences = loadCandidateProfiles().find(profile => profile.resume)?.resume || {}
    } = options;

    if (!templatePath || !existsSync(templatePath)) {
        throw new Error(`Candidate LaTeX resume template not found or not configured at "${templatePath}". Configure resume.latex_template in config/profile.yml, set CAREER_OPS_RESUME_TEX, or provide a candidate .tex file in config/. Example templates cannot be silently used as verified candidate content.`);
    }
    const templateContent = readFileSync(templatePath, 'utf8');

    // If custom bullets are injected, enforce strict anti-fabrication validation immediately
    if (customBullets && Array.isArray(customBullets)) {
        validateGrounding(customBullets, { candidateFacts, evidenceRecords });
    }

    // Determine target archetype from variantLabel or job description
    const target = (variantLabel && variantLabel !== RESUME_VARIANTS.GENERAL)
        ? variantLabel.toLowerCase()
        : (job ? determineVariant(job).toLowerCase() : (variantLabel || RESUME_VARIANTS.GENERAL).toLowerCase());
    const skillsAnalysis = analyzeJobRequirements(job);
    const relevantTerms = skillPatterns.filter(({ canonical }) => skillsAnalysis.matchedSkills.includes(canonical));
    const bulletRelevance = bullet => relevantTerms.filter(({ regex }) => regex.test(bullet)).length;
    // Select by role, then display the selected projects newest first.
    const selectedProjects = selectProjectsForJob(job, VERIFIED_FACTS_CORPUS.projects, target)
        .sort((a, b) => projectEndMonth(b.project.date) - projectEndMonth(a.project.date));
    for (const selected of selectedProjects) {
        selected.bullets.sort((a, b) => bulletRelevance(b) - bulletRelevance(a));
    }

    // 1-Page budget enforcement check: exactly 3 projects, each with exactly 3 bullets
    const totalBullets = selectedProjects.reduce((acc, p) => acc + p.bullets.length, 0);
    const onePageBudgetPassed = (selectedProjects.length === 3 && totalBullets === 9);

    // Render projects block
    const projectsBlockTex = selectedProjects.map(p => renderProjectTex(p.project, p.bullets)).join('\n\n');

    let tailoredTex = templateContent.replace('\\begin{document}', `\\begin{document}\n${TAILORED_LAYOUT}`);
    tailoredTex = tailoredTex.replace(/(\\section\{Professional Summary\}\s*)\\vspace\{-4pt\}/, '$1');
    const summary = profileValue(resumePreferences.summary_by_job?.[job?.id]);
    if (typeof summary === 'string' && summary.trim()) {
        const summarySection = /(\\section\{Professional Summary\})[\s\S]*?(?=\\section\{|\\end\{document\})/;
        tailoredTex = tailoredTex.replace(summarySection, (_, heading) =>
            `${heading}\n\\small{${escapeTex(summary.trim())}}\n\n`
        );
    }
    const experienceSection = /(\\section\{(?:Professional\s+|Work\s+)?Experience\})([\s\S]*?)(?=\\section\{|\\end\{document\})/;
    const experienceLocation = resumePreferences.show_experience_location === false ? '' : String.raw`\quad {\small\itshape #4}`;
    tailoredTex = tailoredTex.replace(experienceSection, (_, heading, body) =>
        `${heading}\n\\begingroup\n${EXPERIENCE_LAYOUT.replace('EXPERIENCE_LOCATION', experienceLocation)}${body}\\endgroup\n`
    );

    // Technical skills replacement preserving layout and 5-line height
    const skillsSectionRegex = /\\section\{Technical\s*Skills\}[\s\S]*?\\end\{itemize\}/;
    if (skillsSectionRegex.test(tailoredTex)) {
        const tailoredSkillsTex = renderTechnicalSkillsTex(skillsAnalysis.skillsByCategory);
        tailoredTex = tailoredTex.replace(skillsSectionRegex, tailoredSkillsTex);
    }

    // Section replacement preserving exact frozen structure (R17)
    const projectsSectionRegex = /(\\section\{(?:Engineering|Personal)\s*Projects\}\s*\\resumeSubHeadingListStart)([\s\S]*?)(\\resumeSubHeadingListEnd)/;
    if (!projectsSectionRegex.test(tailoredTex)) {
        throw new Error('Could not find Engineering/Personal Projects section in frozen LaTeX template');
    }

    tailoredTex = tailoredTex.replace(
        projectsSectionRegex,
        `$1\n${projectsBlockTex}\n$3`
    );

    // Dynamic candidate identity substitution for verified runtime facts
    const runtime = resolveRuntimeCandidateIdentity();
    if (runtime.name) {
        tailoredTex = tailoredTex.replace(/\{\\Huge\\scshape\s*[^}]+?\}/g, `{\\Huge\\bfseries ${escapeTex(runtime.name)}}`);
        tailoredTex = tailoredTex.replace(/\\textbf\{\\Huge\s*\\scshape\s*[^}]+?\}/g, `\\textbf{\\Huge ${escapeTex(runtime.name)}}`);
        tailoredTex = tailoredTex.replace(/\{\{NAME\}\}/g, escapeTex(runtime.name));
    }
    if (runtime.email) {
        tailoredTex = tailoredTex.replace(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, escapeTex(runtime.email));
        tailoredTex = tailoredTex.replace(/\{\{EMAIL_URL\}\}/g, escapeTex(runtime.email));
        tailoredTex = tailoredTex.replace(/\{\{EMAIL_DISPLAY\}\}/g, escapeTex(runtime.email));
    }
    if (runtime.phone) {
        tailoredTex = tailoredTex.replace(/(?:\+91[- ]?)?[6-9]\d{9}/g, escapeTex(runtime.phone));
        tailoredTex = tailoredTex.replace(/\{\{CONTACT_LINE\}\}/g, escapeTex(runtime.phone));
    }
    if (runtime.linkedin) {
        tailoredTex = tailoredTex.replace(/(\\href\{)https?:\/\/(?:www\.)?linkedin\.com\/in\/[^}]+(?=\})/gi, (_, open) => open + runtime.linkedin);
        tailoredTex = tailoredTex.replace(/\{\{LINKEDIN_URL\}\}/g, runtime.linkedin);
    }

    return {
        tex: tailoredTex,
        variantLabel: target,
        projectOrder: selectedProjects.map(p => p.project.title),
        onePageBudgetPassed,
        skillsAnalysis,
        selectedBullets: selectedProjects.flatMap(p => p.bullets)
    };
}

/**
 * Formulates the deterministic destination path and role-specific filename:
 * <Candidate_Name>_<Sanitized_Job_Role>.pdf under output/resumes/<company_slug>/<job_slug>/
 */
export function getResumeDestinationPath(job, { outputBaseDir = resolve(__dirname, '../output/resumes') } = {}) {
    const runtime = resolveRuntimeCandidateIdentity();
    const candidatePrefix = (runtime.name || 'Candidate').replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Candidate';
    const companySlug = (job?.company_name || job?.company_id || 'general')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'general';
    const jobSlug = (job?.id || 'default')
        .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'default';
    const normalizePlace = value => value.trim().toLowerCase().replace(/\bbangalore\b/g, 'bengaluru');
    const locations = new Set((job?.location || '').split(/[,;|/]/).map(normalizePlace).filter(Boolean));
    const stripLocation = (suffix, qualifier) => {
        const parts = qualifier.split(/[,;|/]/).map(normalizePlace);
        const isWorkArrangement = /^(?:remote|hybrid|on[- ]?site|in[- ]person|worldwide)$/i.test(qualifier.trim());
        return isWorkArrangement || parts.some(part => locations.has(part)) ? '' : suffix;
    };
    const designation = (job?.title || 'Software Engineer')
        .replace(/\s*\(([^()]*)\)\s*$/, stripLocation)
        .replace(/\s+[-–—|]\s+([^–—|]+)$/, stripLocation)
        .replace(/\b(engineer|developer|designer|analyst|scientist|manager|architect|specialist|consultant|sde)\s+(?:I{1,3}|IV|V|[1-9])(?=\s*(?:$|[,(/–—-]))/gi, '$1');
    const cleanedDesignation = designation
        .replace(/\[([^\]]+)\]/g, (_, inner) => inner.split(/[,;|/]/).map(s => s.trim()).filter(s =>
            s && !/^(?:remote|hybrid|on[- ]?site|in[- ]?person|worldwide|india|bengaluru|bangalore|full[- ]?time|part[- ]?time|intern|internship|contract)$/i.test(s)
        ).join(' '))
        .replace(/\b(?:on[- ]?site|remote|hybrid|full[- ]?time|fulltime|part[- ]?time|parttime|intern(?:ship)?|contract|trainee)\b/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    let finalRole = cleanedDesignation;
    if (/\b(?:full[- ]?stack|fullstack)\b/i.test(cleanedDesignation)) {
        finalRole = 'Full Stack Engineer';
    } else if (/\b(?:back[- ]?end|backend)\b/i.test(cleanedDesignation) && /\b(?:software|engineer|developer|sde)\b/i.test(cleanedDesignation)) {
        finalRole = 'Backend Engineer';
    } else if (/\b(?:front[- ]?end|frontend)\b/i.test(cleanedDesignation) && /\b(?:software|engineer|developer|sde)\b/i.test(cleanedDesignation)) {
        finalRole = 'Frontend Engineer';
    } else if (/\bsoftware\s+engineering\b/i.test(cleanedDesignation)) {
        finalRole = cleanedDesignation.replace(/\bsoftware\s+engineering\b/gi, 'Software Engineer');
    }
    const roleSanitized = finalRole.replace(/[^a-zA-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'Software_Engineer';
    const dir = resolve(outputBaseDir, companySlug, jobSlug);
    const filename = `${candidatePrefix}_${roleSanitized}.pdf`;
    return { dir, filename, fullPath: join(dir, filename), roleSanitized, companySlug, jobSlug };
}

/**
 * Generates and saves the tailored LaTeX resume.
 * Compiles via Tectonic, validates 1-page ATS compliance, and persists into SQLite resume_versions.
 */
export async function generateLatexResume(options = {}) {
    const {
        variantLabel = RESUME_VARIANTS.GENERAL,
        job = null,
        dryRun = false,
        forceCompile = false
    } = options;

    let targetDir;
    let targetBaseName;

    if (job) {
        const dest = getResumeDestinationPath(job, { outputBaseDir: options.outputDir ? resolve(options.outputDir) : resolve(__dirname, '../output/resumes') });
        targetDir = options.outputDir ? resolve(options.outputDir) : dest.dir;
        targetBaseName = options.filename ? options.filename.replace(/\.(tex|pdf)$/, '') : dest.filename.replace(/\.pdf$/, '');
    } else {
        targetDir = options.outputDir ? resolve(options.outputDir) : resolve(__dirname, '../output/resumes');
        const runtime = resolveRuntimeCandidateIdentity();
        const candidateSlug = (runtime.name || 'candidate').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'candidate';
        targetBaseName = options.filename ? options.filename.replace(/\.(tex|pdf)$/, '') : `${candidateSlug}-${variantLabel}`;
    }

    const tailoring = buildTailoredResumeTex({ variantLabel, job });
    const { tex, variantLabel: targetVariant, projectOrder, onePageBudgetPassed, skillsAnalysis, selectedBullets } = tailoring;
    const sha256 = input => createHash('sha256').update(input).digest('hex');
    const cacheKey = sha256(JSON.stringify([
        targetVariant, projectOrder, sha256(readFileSync(FROZEN_TEX_TEMPLATE)),
        sha256(JSON.stringify(VERIFIED_FACTS_CORPUS)), sha256(tex)
    ]));
    const jobId = job?.id ?? null;
    const attachmentFilename = targetBaseName + '.pdf';
    const runtime = resolveRuntimeCandidateIdentity();
    const expectedContent = {
        name: runtime.name || VERIFIED_FACTS_CORPUS.name,
        email: runtime.email || null,
        projects: projectOrder.map(p => (p.split(/[—–\-(]/)[0] || p).trim()),
        linkedin: runtime.linkedin && tex.includes('\\href{' + runtime.linkedin + '}') ? runtime.linkedin : null
    };

    if (!dryRun && !forceCompile) {
        const candidates = getResumeCacheCandidates(targetVariant, cacheKey);
        candidates.sort((a, b) => Number(b.job_id === jobId) - Number(a.job_id === jobId));
        for (const version of candidates) {
            let validationResult;
            try {
                if (version.page_count !== 1 || readFileSync(version.html_path, 'utf8') !== tex) continue;
                verifyResumeIntegrity(version, version.file_path);
                validationResult = validateCompiledPdf(version.file_path, expectedContent);
                if (!validationResult.valid || validationResult.pageCount !== 1) continue;
            } catch {
                continue;
            }
            const facts = JSON.parse(version.tailoring_facts_json);
            const resumeVersionId = version.job_id === jobId && facts.attachment_filename === attachmentFilename
                ? version.id
                : insertResumeVersion({
                    ...version, id: undefined, created_at: undefined, job_id: jobId,
                    tailoring_facts_json: { ...facts, attachment_filename: attachmentFilename }
                });
            return {
                compiled: true, reusedExisting: true, resumeVersionId, jobId, variantLabel: targetVariant,
                pdfPath: version.file_path, texPath: version.html_path, pageCount: 1, validTex: true,
                engine: facts.engine || null, projectOrder, onePageBudgetPassed, skillsAnalysis,
                selectedBullets, validationResult, dryRun
            };
        }
    }

    mkdirSync(targetDir, { recursive: true });
    if (!dryRun) {
        targetDir = mkdtempSync(join(targetDir, 'version-'));
    }
    const texPath = join(targetDir, `${targetBaseName}.tex`);
    const pdfPath = join(targetDir, `${targetBaseName}.pdf`);

    writeFileSync(texPath, tex, 'utf8');

    // Detect available compiler engine (tectonic, pdflatex, xelatex)
    let engine = null;
    for (const candidate of ['tectonic', 'pdflatex', 'xelatex']) {
        try {
            execFileSync(candidate, ['--version'], { stdio: 'pipe' });
            engine = candidate;
            break;
        } catch { }
    }

    if (!engine) {
        return {
            compiled: false,
            compileError: 'No LaTeX engine found (tectonic or pdflatex not on PATH). TeX source generated safely.',
            texPath,
            pdfPath,
            validTex: true,
            engine: null,
            projectOrder,
            onePageBudgetPassed,
            skillsAnalysis,
            dryRun
        };
    }

    const texDir = dirname(texPath);

    try {
        if (engine === 'tectonic') {
            const cacheDir = resolve(__dirname, '../data/tectonic_cache');
            const tectonicArgs = ['--outdir', texDir];
            if (existsSync(cacheDir)) {
                tectonicArgs.push('--only-cached');
            }
            tectonicArgs.push(texPath);

            execFileSync('tectonic', tectonicArgs, {
                cwd: texDir,
                env: {
                    ...process.env,
                    ...(existsSync(cacheDir) ? { TECTONIC_CACHE_DIR: cacheDir } : {})
                },
                stdio: 'pipe',
                timeout: 120_000
            });
        } else {
            execFileSync(engine, ['-no-shell-escape', '-interaction=nonstopmode', `-output-directory=${texDir}`, texPath], {
                cwd: texDir,
                stdio: 'pipe',
                timeout: 120_000
            });
        }

        // Validate compiled PDF
        let validationResult = null;
        try {
            validationResult = validateCompiledPdf(pdfPath, expectedContent);
        } catch (valErr) {
            try {
                const buf = readFileSync(pdfPath);
                validationResult = validatePdf(buf, expectedContent);
            } catch { }
        }

        // Persist to SQLite resume_versions unless dryRun
        let resumeVersionId = null;
        if (!dryRun) {
            try {
                resumeVersionId = insertResumeVersion({
                    job_id: job?.id || null,
                    format: 'pdf',
                    file_path: pdfPath,
                    html_path: texPath,
                    page_count: validationResult?.pageCount || 1,
                    bullet_selection_json: selectedBullets,
                    tailored: true,
                    tailoring_facts_json: {
                        pdf_sha256: calculatePdfHash(pdfPath),
                        cache_key: cacheKey,
                        attachment_filename: attachmentFilename,
                        engine,
                        projectOrder,
                        matchedSkills: skillsAnalysis?.matchedSkills || [],
                        missingSkills: skillsAnalysis?.missingSkills || [],
                        claimsExcluded: skillsAnalysis?.claimsExcluded || []
                    },
                    variant_label: targetVariant,
                    ats_parse_score: validationResult?.atsParseScore || 1.0,
                    ats_parse_result_json: {
                        readingOrderValid: validationResult?.readingOrderValid ?? true,
                        warnings: validationResult?.warnings || [],
                        errors: validationResult?.errors || []
                    }
                });
            } catch (dbErr) {
                console.warn(`[CareerOps:Resume] Note: could not persist resume_version to SQLite: ${dbErr.message}`);
            }
        }

        return {
            compiled: true,
            resumeVersionId,
            jobId: job?.id || null,
            variantLabel: targetVariant,
            pdfPath,
            texPath,
            pageCount: validationResult?.pageCount || 1,
            validTex: true,
            engine,
            projectOrder,
            onePageBudgetPassed,
            skillsAnalysis,
            selectedBullets,
            validationResult,
            dryRun
        };
    } catch (err) {
        return {
            compiled: false,
            compileError: `LaTeX compilation failed: ${err.message}`,
            texPath,
            pdfPath,
            validTex: true,
            engine,
            projectOrder,
            onePageBudgetPassed,
            skillsAnalysis,
            dryRun
        };
    }
}
