// Inspect challenges without interacting with them or reading challenge tokens.
export async function detectHumanVerification(page) {
    const clear = { blocked: false, status: 'CLEAR', provider: null, reason: null };
    try {
        if (!page || typeof page.evaluate !== 'function') throw new Error('Page inspection unavailable');
        const frames = typeof page.frames === 'function' ? page.frames() : [page];
        for (const frame of frames) {
            if (frame !== page && frame.parentFrame?.()) {
                const element = await frame.frameElement();
                try { if (!(await element.isVisible())) continue; } finally { await element.dispose(); }
            }
            const result = await frame.evaluate(() => {
                const visible = el => {
                    if (!el || !el.getClientRects().length) return false;
                    for (let p = el; p; p = p.parentElement) {
                        const s = getComputedStyle(p);
                        if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
                    }
                    return true;
                };
                const any = selector => [...document.querySelectorAll(selector)].some(visible);
                const blocked = (status, provider, reason) => ({ blocked: true, status, provider, reason });
                if (any('iframe[src*="/recaptcha/"][src*="/bframe"]')) return blocked('CAPTCHA', 'recaptcha', 'Visible reCAPTCHA challenge');
                if (any('iframe[src*="hcaptcha.com"][src*="challenge"], [role="dialog"][data-hcaptcha-response]')) return blocked('CAPTCHA', 'hcaptcha', 'Visible hCaptcha challenge');
                const text = document.body?.innerText || '';
                const title = document.title || '';
                if (/just a moment|checking your browser/i.test(title) || /verify (?:that )?you are human|checking your browser/i.test(text)) return blocked('INTERSTITIAL', 'cloudflare', 'Human verification interstitial');
                if (any('iframe[src*="challenges.cloudflare.com"]')) return blocked('CAPTCHA', 'turnstile', 'Visible Turnstile verification widget');
                if (any('input[type="password"], input[autocomplete="one-time-code"]') || (any('input:not([type="hidden"])') && /enter (?:the |your )?(?:verification|authentication|security) code|two.factor authentication|code from your authenticator/i.test(text))) return blocked('AUTHENTICATION_REQUIRED', 'login_mfa', 'Login or MFA requires user input');
                return { blocked: false, status: 'CLEAR', provider: null, reason: null };
            });
            if (!result || typeof result.blocked !== 'boolean' || typeof result.status !== 'string') throw new Error('Invalid verification inspection result');
            if (result.blocked) return result;
        }
        if (!frames.length) throw new Error('No inspectable browser document');
        return clear;
    } catch (err) {
        return { blocked: true, status: 'UNABLE_TO_VERIFY', provider: null, reason: err.message };
    }
}
