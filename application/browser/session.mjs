/**
 * application/browser/session.mjs — Browser Session Management & Authentication Handoff
 *
 * Implements Milestone 3D Part 4:
 *   - Persistent Playwright browser session (`launchPersistentContext`)
 *   - Headful by default for application preparation, headless support for testing
 *   - Isolated local user data directory
 *   - Integration with controlled egress proxy & defense-in-depth security
 *   - Authentication handoff, MFA/CAPTCHA pause, and safe recovery
 */

import { mkdirSync, existsSync } from 'fs';
import { resolve, dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';
import { startEgressProxy } from './egress-proxy.mjs';
import { attachBrowserSecurity } from './security.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROFILE_DIR = resolve(__dirname, '../../data/browser_profile');

export function isMatchingPortalPage(pageUrl, expectedUrl) {
    try {
        const current = new URL(pageUrl);
        const expected = new URL(expectedUrl);
        const normalizePath = value => value.replace(/\/(?:application|apply)\/?$/i, '').replace(/\/$/, '');
        return current.origin === expected.origin && normalizePath(current.pathname) === normalizePath(expected.pathname);
    } catch {
        return false;
    }
}

/**
 * Detects locally installed standard web browsers on Windows / host OS.
 * Prioritizes Google Chrome, then Microsoft Edge.
 */
export function detectInstalledBrowser(preferredBrowser = process.env.CAREER_OPS_BROWSER) {
    const isWin = process.platform === 'win32';
    if (!isWin) {
        return null;
    }

    const chromeCandidates = [
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe')
    ];

    const edgeCandidates = [
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
        join(process.env.LOCALAPPDATA || '', 'Microsoft\\Edge\\Application\\msedge.exe')
    ];

    const prefersChrome = preferredBrowser && preferredBrowser.toLowerCase() === 'chrome';

    if (prefersChrome) {
        for (const p of chromeCandidates) {
            if (p && existsSync(p)) {
                return {
                    name: 'chrome',
                    channel: 'chrome',
                    executablePath: p
                };
            }
        }
    }

    for (const p of edgeCandidates) {
        if (p && existsSync(p)) {
            return {
                name: 'msedge',
                channel: 'msedge',
                executablePath: p
            };
        }
    }

    for (const p of chromeCandidates) {
        if (p && existsSync(p)) {
            return {
                name: 'chrome',
                channel: 'chrome',
                executablePath: p
            };
        }
    }

    return null;
}

/**
 * Creates and launches a secure, persistent browser session.
 */
export function createReusableBrowserSession(options = {}) {
    let session;
    const getSession = () => {
        session ??= createBrowserSession(options).catch(error => {
            session = null;
            throw error;
        });
        return session;
    };
    return {
        getPage: async () => (await getSession()).getPage(),
        navigate: async (...args) => (await getSession()).navigate(...args),
        preserveForHuman: async () => (await getSession()).preserveForHuman?.(),
        close: async () => {
            const openSession = session;
            session = null;
            if (openSession) await (await openSession).close();
        }
    };
}

export async function createBrowserSession(options = {}) {
    const {
        headless = false,
        profileDir = DEFAULT_PROFILE_DIR,
        enableEgressProxy = true,
        allowedDomains = [],
        allowAllPublicDomains = true,
        allowedLocalOrigins = [],
        expectedTargetId = null,
        requireExistingPage = false,
        reuseOpenPage = false,
        expectedUrl = null,
        preserveCdpPage = false,
        logger = null,
        viewport = { width: 1280, height: 900 },
        cdpUrl = process.env.CAREER_OPS_CDP_URL ?? (headless ? null : 'http://127.0.0.1:9333')
    } = options;

    // 1. Optional CDP attach to the user's running Edge/Chrome window (no MCP upload limits)
    const resolvedCdpUrl = cdpUrl === true ? 'http://127.0.0.1:9333' : cdpUrl;
    if (resolvedCdpUrl) {
        try {
            const cdpBrowser = await chromium.connectOverCDP(resolvedCdpUrl, { timeout: 5000 });
            const cdpContext = cdpBrowser.contexts()[0] || await cdpBrowser.newContext({ viewport });
            let reusablePage = reuseOpenPage && expectedUrl
                ? cdpContext.pages().slice().reverse().find(page => isMatchingPortalPage(page.url(), expectedUrl))
                : null;
            if (expectedTargetId) {
                reusablePage = null;
                for (const candidate of cdpContext.pages()) {
                    const targetSession = await cdpContext.newCDPSession(candidate);
                    try {
                        if ((await targetSession.send('Target.getTargetInfo')).targetInfo.targetId === expectedTargetId) reusablePage = candidate;
                    } finally { await targetSession.detach(); }
                    if (reusablePage) break;
                }
            }
            if (requireExistingPage && !reusablePage) { await cdpBrowser.close(); throw new Error("Checkpoint tab is missing; refusing to reopen or resubmit"); }
            let preservePage = preserveCdpPage;
            const cdpPage = reusablePage || await cdpContext.newPage();
            if (logger) logger(`[Session] Attached to running browser via CDP (${resolvedCdpUrl})`);

            const security = await attachBrowserSecurity(cdpPage, {
                allowedDomains,
                allowAllPublicDomains,
                allowedLocalOrigins,
                logger: (msg) => { if (logger) logger(`[Security] ${msg}`); }
            });

            const cdpSession = {
                context: cdpContext,
                egressProxy: null,
                security,
                profileDir,
                headless: false,
                browserInfo: {
                    name: 'cdp',
                    executablePath: resolvedCdpUrl,
                    channel: 'cdp',
                    profileDir,
                    headless: false
                },
                preserveForHuman() { preservePage = true; },
                async getPage() {
                    return cdpPage;
                },
                async navigate(url, { waitUntil = 'domcontentloaded', timeout = 30000 } = {}) {
                    const res = await cdpPage.goto(url, { waitUntil, timeout });
                    await cdpPage.bringToFront().catch(() => {});
                    return res;
                },
                async close() {
                    // Keep a reviewed application tab available to a later CLI resume.
                    // Browser.close() on this Playwright CDP connection disconnects
                    // its transport; it does not close the already-running Edge process.
                    if (!preservePage) {
                        try { await cdpPage.close(); } catch {}
                    }
                    try { await cdpBrowser.close(); } catch {}
                }
            };
            return cdpSession;
        } catch (err) {
            if (requireExistingPage || options.cdpUrl) throw err;
            if (logger) logger(`[Session] CDP attach (${resolvedCdpUrl}) unavailable (${err.message}); falling back to local browser launch`);
        }
    }

    if (requireExistingPage) throw new Error("Checkpoint recovery requires the existing visible CDP session");
    mkdirSync(profileDir, { recursive: true });

    let egressProxy = null;
    let proxyConfig = undefined;

    if (enableEgressProxy) {
        egressProxy = await startEgressProxy({
            logger: (msg) => { if (logger) logger(`[Egress] ${msg}`); }
        });
        proxyConfig = {
            server: egressProxy.url
        };
    }

    const launchArgs = [
        '--no-default-browser-check',
        '--disable-blink-features=AutomationControlled',
        '--disable-dev-shm-usage'
    ];

    const preferred = options.browser || options.channel || process.env.CAREER_OPS_BROWSER;
    const detectedBrowser = detectInstalledBrowser(preferred);
    const contextOptions = {
        headless,
        viewport,
        proxy: proxyConfig,
        args: launchArgs,
        acceptDownloads: false,
        serviceWorkers: 'block' // Defense-in-depth: block service workers to guarantee route interception
    };

    if (options.executablePath) {
        contextOptions.executablePath = options.executablePath;
    } else if (options.channel) {
        contextOptions.channel = options.channel === 'edge' ? 'msedge' : options.channel;
    } else if (options.browser === 'edge' || options.browser === 'msedge') {
        contextOptions.channel = 'msedge';
    } else if (!options.useBundledChromium && detectedBrowser?.channel && !headless) {
        contextOptions.channel = detectedBrowser.channel;
    }

    const context = await chromium.launchPersistentContext(profileDir, contextOptions);

    // Tab crash and disconnect resilience
    context.on('page', (p) => {
        p.on('crash', () => {
            if (logger) logger('[Session Error] Page crashed in browser session.');
        });
    });

    // Attach defense-in-depth route security
    const security = await attachBrowserSecurity(context, {
        allowedDomains,
        allowAllPublicDomains,
        allowedLocalOrigins,
        logger: (msg) => { if (logger) logger(`[Security] ${msg}`); }
    });

    const session = {
        context,
        egressProxy,
        security,
        profileDir,
        headless,
        browserInfo: {
            name: contextOptions.channel || detectedBrowser?.name || 'chromium',
            executablePath: contextOptions.executablePath || detectedBrowser?.executablePath || 'bundled',
            channel: contextOptions.channel || null,
            profileDir,
            headless
        },

        /**
         * Opens or retrieves the active page.
         */
        async getPage() {
            const pages = context.pages();
            if (pages.length > 0) return pages[0];
            return context.newPage();
        },

        /**
         * Navigates safely to an application portal.
         */
        async navigate(url, { waitUntil = 'domcontentloaded', timeout = 30000 } = {}) {
            const page = await session.getPage();
            const res = await page.goto(url, { waitUntil, timeout });
            if (!headless) {
                await page.bringToFront().catch(() => {});
            }
            return res;
        },

        /**
         * Pauses execution for manual user authentication or CAPTCHA resolution.
         */
        async pauseForHumanIntervention(page, {
            reason = 'Manual intervention required',
            checkResolvedFn = null,
            timeoutMs = 300000 // 5 minutes max wait
        } = {}) {
            if (logger) logger(`[Session PAUSE] ${reason}. Please complete in browser window...`);

            const startTime = Date.now();
            while (Date.now() - startTime < timeoutMs) {
                if (checkResolvedFn) {
                    try {
                        const resolved = await checkResolvedFn(page);
                        if (resolved) {
                            if (logger) logger('[Session RESUMED] Human intervention verified resolved.');
                            return { resolved: true, waitedMs: Date.now() - startTime };
                        }
                    } catch {}
                }
                await new Promise((r) => setTimeout(r, 1000));
            }

            return { resolved: false, timedOut: true, waitedMs: timeoutMs };
        },

        /**
         * Shuts down context and egress proxy cleanly.
         */
        async close() {
            try {
                await context.close();
            } catch {}
            if (egressProxy) {
                try {
                    await egressProxy.stop();
                } catch {}
            }
        }
    };

    return session;
}
