import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { closeDb, getDb } from '../db/db.mjs';

const script = fileURLToPath(import.meta.url);
const workspace = resolve(dirname(script), '..');
const temporaryResumeExtensions = new Set(['.tex', '.aux', '.log', '.fls', '.fdb_latexmk']);
const testDatabase = /^test_.+\.db(?:-wal|-shm|-journal|\.lock)?$/i;

function stat(path) {
    try { return lstatSync(path); }
    catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function* artifacts(directory) {
    if (!stat(directory)?.isDirectory()) return;
    for (const name of readdirSync(directory)) {
        const path = resolve(directory, name);
        const info = stat(path);
        if (info?.isDirectory()) yield* artifacts(path);
        else if (info?.isFile()) yield { path, info };
    }
}

function protectionSet(db, root) {
    const paths = new Set();
    const key = path => process.platform === 'win32' ? path.toLowerCase() : path;
    const remember = path => {
        if (typeof path !== 'string' || !path) return;
        paths.add(key(resolve(root, path)));
    };
    const visitMetadata = value => {
        if (typeof value === 'string' && /\.(?:pdf|tex|png|md|json)$/i.test(value)) remember(value);
        else if (Array.isArray(value)) value.forEach(visitMetadata);
        else if (value && typeof value === 'object') Object.values(value).forEach(visitMetadata);
    };
    for (const resume of db.prepare('SELECT file_path, html_path FROM resume_versions').iterate()) {
        remember(resume.file_path);
        remember(resume.html_path);
    }
    for (const app of db.prepare('SELECT review_packet_path, report_path, execution_metadata_json FROM applications').iterate()) {
        remember(app.review_packet_path);
        if (app.review_packet_path?.endsWith('.md')) remember(app.review_packet_path.slice(0, -3) + '.json');
        remember(app.report_path);
        // Fail closed if the location of an application artifact cannot be read.
        visitMetadata(JSON.parse(app.execution_metadata_json || '{}'));
    }
    return path => paths.has(key(path)) || /_confirmation\.png$/i.test(path);
}

function cleanupPlan(root, cutoff, protectedPath) {
    const output = resolve(root, 'output');
    const candidates = [];
    const add = (file, reason) => {
        if (file.info.mtimeMs <= cutoff && !protectedPath(file.path)) candidates.push({ ...file, reason });
    };

    if (stat(output)?.isDirectory()) {
        const pdfs = new Map();
        for (const file of artifacts(resolve(output, 'resumes'))) {
            const extension = extname(file.path).toLowerCase();
            if (temporaryResumeExtensions.has(extension)) add(file, 'unreferenced LaTeX artifact');
            if (extension !== '.pdf') continue;
            const digest = createHash('sha256').update(readFileSync(file.path)).digest('hex');
            if (!pdfs.has(digest)) pdfs.set(digest, []);
            pdfs.get(digest).push(file);
        }
        for (const group of pdfs.values()) {
            group.sort((a, b) => Number(protectedPath(b.path)) - Number(protectedPath(a.path)) || a.info.mtimeMs - b.info.mtimeMs || a.path.localeCompare(b.path));
            for (const file of group.slice(1)) add(file, 'unreferenced byte-identical PDF copy');
        }
        for (const directory of ['screenshots', 'review-packets', 'review_packets']) {
            for (const file of artifacts(resolve(output, directory))) {
                if (/\.(?:png|md|json)$/i.test(file.path)) add(file, 'expired unreferenced review artifact');
            }
        }
        // Never follow a symlink or junction to an audit directory.
        for (const name of readdirSync(output).filter(name => /^(?:truth|performance|live-pilot|live_dry_runs|signoff|audit_resumes|archive)$/i.test(name) || /^test[_-]/i.test(name))) {
            for (const file of artifacts(resolve(output, name))) add(file, 'expired audit or test artifact');
        }
        for (const file of artifacts(resolve(output, 'cover-letters'))) {
            if (extname(file.path).toLowerCase() === '.pdf') add(file, 'expired unreferenced cover letter');
        }
    }

    const data = resolve(root, 'data');
    if (stat(data)?.isDirectory()) {
        const groups = new Map();
        for (const name of readdirSync(data)) {
            if (!testDatabase.test(name)) continue;
            const path = resolve(data, name);
            const info = stat(path);
            const base = name.replace(/(?:-wal|-shm|-journal|\.lock)$/i, '');
            if (!groups.has(base)) groups.set(base, []);
            groups.get(base).push({ path, info });
        }
        for (const files of groups.values()) {
            // A recent sidecar is evidence that the disposable database may be in use.
            if (files.some(file => !file.info?.isFile() || file.info.mtimeMs > cutoff)) continue;
            for (const file of files) add(file, 'stale isolated test database or sidecar');
        }
    }
    const debug = resolve(root, 'debug.log');
    const info = stat(debug);
    if (info?.isFile()) add({ path: debug, info }, 'stale debug log');
    return candidates.sort((a, b) => a.path.localeCompare(b.path));
}

function backupCleanupPlan(root, maxBackups) {
    if (!Number.isFinite(maxBackups) || maxBackups < 1) return [];
    const backupDir = resolve(root, 'data', 'backup');
    if (!stat(backupDir)?.isDirectory()) return [];
    const pinnedName = 'job_agent_backup_20261116.db';
    const allFiles = Array.from(artifacts(backupDir));
    const dbBackups = allFiles
        .filter(f => /\.db$/i.test(f.path) && !f.path.toLowerCase().endsWith(pinnedName))
        .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs || a.path.localeCompare(b.path));
    const keepBases = new Set(dbBackups.slice(0, maxBackups).map(f => f.path.slice(0, -3)));
    const planned = [];
    for (const f of allFiles) {
        if (f.path.toLowerCase().endsWith(pinnedName)) continue;
        const base = f.path.replace(/\.(?:db(?:-wal|-shm)?|md)$/i, '');
        if (keepBases.has(base)) continue;
        if (/\.db(?:-wal|-shm)?$/i.test(f.path) || /^applications_backup_.*\.md$/i.test(f.path.split(sep).pop())) {
            planned.push({ ...f, reason: `exceeds backup retention threshold (keep ${maxBackups})` });
        }
    }
    return planned;
}

function sizeThresholdPlan(root, maxOutputMb, alreadyPlanned, protectedPath) {
    if (!Number.isFinite(maxOutputMb) || maxOutputMb <= 0) return [];
    const output = resolve(root, 'output');
    if (!stat(output)?.isDirectory()) return [];
    const plannedSet = new Set(alreadyPlanned.map(p => p.path));
    const remaining = Array.from(artifacts(output)).filter(f => !plannedSet.has(f.path));
    let totalBytes = remaining.reduce((sum, f) => sum + f.info.size, 0);
    const limitBytes = maxOutputMb * 1024 * 1024;
    if (totalBytes <= limitBytes) return [];

    const evictable = remaining
        .filter(f => !protectedPath(f.path))
        .sort((a, b) => a.info.mtimeMs - b.info.mtimeMs || a.path.localeCompare(b.path));
    const extra = [];
    for (const f of evictable) {
        if (totalBytes <= limitBytes) break;
        extra.push({ ...f, reason: `exceeds output size threshold (${maxOutputMb} MB)` });
        totalBytes -= f.info.size;
    }
    return extra;
}

function pruneEmptyDirs(dir, keepRoot = true) {
    if (!stat(dir)?.isDirectory()) return;
    for (const name of readdirSync(dir)) {
        const sub = resolve(dir, name);
        if (stat(sub)?.isDirectory()) pruneEmptyDirs(sub, false);
    }
    if (!keepRoot && readdirSync(dir).length === 0) {
        try { rmdirSync(dir); } catch {}
    }
}

export function cleanupArtifacts({
    root = workspace,
    days = 7,
    maxBackups = 2,
    maxOutputMb = 250,
    pruneBackups = false,
    apply = false,
    db = getDb(),
    now = Date.now()
} = {}) {
    if (!Number.isFinite(days) || days <= 0) throw new Error('--days must be a positive number');
    root = resolve(root);
    const cutoff = now - days * 86400000;
    const isProtected = protectionSet(db, root);
    const basePlanned = cleanupPlan(root, cutoff, isProtected);
    const backupPlanned = pruneBackups ? backupCleanupPlan(root, maxBackups) : [];
    const thresholdPlanned = sizeThresholdPlan(root, maxOutputMb, [...basePlanned, ...backupPlanned], isProtected);
    const planned = [...basePlanned, ...backupPlanned, ...thresholdPlanned].sort((a, b) => a.path.localeCompare(b.path));
    const summary = { mode: apply ? 'apply' : 'dry-run', days, maxBackups, maxOutputMb, pruneBackups, planned: planned.length, plannedBytes: 0, removed: 0, reclaimedBytes: 0, files: [], skipped: [] };
    if (apply) db.exec('BEGIN IMMEDIATE');
    try {
        const stillProtected = apply ? protectionSet(db, root) : null;
        for (const item of planned) {
            const path = relative(root, item.path);
            if (!path || isAbsolute(path) || path.startsWith('..' + sep)) throw new Error('Artifact escaped workspace');
            summary.plannedBytes += item.info.size;
            summary.files.push({ path, bytes: item.info.size, reason: item.reason });
            if (!apply) continue;
            let changedParent = false;
            for (let parent = dirname(item.path); parent !== root; parent = dirname(parent)) {
                if (!stat(parent)?.isDirectory()) { changedParent = true; break; }
            }
            const latest = changedParent ? null : stat(item.path);
            if (!latest?.isFile() || latest.mtimeMs !== item.info.mtimeMs || latest.size !== item.info.size || stillProtected(item.path)) {
                summary.skipped.push(path);
                continue;
            }
            if (item.reason === 'stale isolated test database or sidecar' && /(?:-wal|-shm|-journal|\.lock)$/i.test(item.path)) {
                // A failed removal of the DB leaves its sidecars intact.
                if (stat(item.path.replace(/(?:-wal|-shm|-journal|\.lock)$/i, ''))) {
                    summary.skipped.push(path);
                    continue;
                }
            }
            try {
                unlinkSync(item.path);
                summary.removed++;
                summary.reclaimedBytes += latest.size;
            } catch (error) {
                summary.skipped.push(path + ' (' + error.code + ')');
            }
        }
        if (apply) {
            pruneEmptyDirs(resolve(root, 'output'), true);
        }
        return summary;
    } finally {
        if (apply) db.exec('ROLLBACK');
    }
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
    try {
        const args = process.argv.slice(2);
        const dayOption = args.indexOf('--days');
        const backupOption = args.indexOf('--max-backups');
        const sizeOption = args.indexOf('--max-output-mb');
        if (args.includes('--apply') && args.includes('--dry-run')) throw new Error('Choose either --dry-run or --apply');
        const days = dayOption < 0 ? 7 : Number(args[dayOption + 1]);
        const maxBackups = backupOption < 0 ? 2 : Number(args[backupOption + 1]);
        const maxOutputMb = sizeOption < 0 ? 250 : Number(args[sizeOption + 1]);
        const pruneBackups = args.includes('--prune-backups');
        console.log(JSON.stringify(cleanupArtifacts({ days, maxBackups, maxOutputMb, pruneBackups, apply: args.includes('--apply') }), null, 2));
    } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
    } finally {
        closeDb();
    }
}
