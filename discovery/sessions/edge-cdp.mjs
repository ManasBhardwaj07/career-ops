import { chromium } from 'playwright';
import { SessionVault, sessionVault } from './session-vault.mjs';
import { detectHumanVerification } from '../../application/browser/challenge-detector.mjs';

const origins = { wellfound: 'https://wellfound.com', cutshort: 'https://cutshort.io', instahyre: 'https://www.instahyre.com', internshala: 'https://internshala.com', hirist: 'https://www.hirist.com' };

/** In-memory session access. Cookies never leave the private browser/vault. */
export async function connectCandidatePortalSession(cdpUrl, { timeoutMs = 2000 } = {}) {
    if (!cdpUrl) return null;
    const browser = await chromium.connectOverCDP(cdpUrl, { timeout: timeoutMs });
    const context = browser.contexts()[0];
    if (!context) { await browser.close(); throw new Error('CDP has no candidate browser context'); }
    const sessions = new Map();
    try {
        for (const [provider, origin] of Object.entries(origins)) {
            const cookies = await context.cookies(origin);
            if (cookies.some(cookie => /auth|session|token|angellist/i.test(cookie.name))) sessions.set(provider, { cookies });
        }
    } catch (error) { await browser.close(); throw error; }
    class BrowserVault extends SessionVault {
        loadSession(provider) { return sessions.get(provider) || sessionVault.loadSession(provider); }
    }
    return {
        vault: new BrowserVault(), sessionProviders: [...sessions.keys()],
        async inspect(provider) {
            const host = new URL(origins[provider]).hostname.replace(/^www\./, '');
            const page = context.pages().find(page => {
                try { return new URL(page.url()).hostname.replace(/^www\./, '') === host; } catch { return false; }
            });
            return page ? detectHumanVerification(page) : {blocked:false,status:'NO_OPEN_PAGE'};
        },
        async fetch(provider, url, options = {}) {
            const u = new URL(url); const expected = new URL(origins[provider]);
            const allowedHost = u.hostname === expected.hostname || (provider === 'hirist' && u.hostname === 'gladiator.hirist.com');
            if (u.protocol !== 'https:' || !allowedHost || u.username || u.password) throw new Error('Portal request destination is not approved');
            const response = await context.request.fetch(url, { method: options.method || 'GET', headers: options.headers,
                data: options.body, timeout: options.timeoutMs || 10000, maxRedirects: 0, failOnStatusCode: false });
            const body = await response.text(); const status = response.status();
            return { status, ok: status >= 200 && status < 300, url: response.url(), redirected: status >= 300 && status < 400,
                text: async () => body, json: async () => JSON.parse(body), headers: { get: name => response.headers()[name.toLowerCase()] } };
        },
        close: () => browser.close()
    };
}
