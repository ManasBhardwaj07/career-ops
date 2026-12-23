const aggregators = ['himalayas.app', 'weworkremotely.com', 'remoteok.com', 'jobicy.com', 'news.ycombinator.com', 'hirist.tech', 'hirist.com'];
const ats = ['greenhouse.io', 'ashbyhq.com', 'lever.co', 'myworkdayjobs.com', 'smartrecruiters.com', 'workable.com', 'recruitee.com'];
export function isRestrictedJobBoardUrl(url) {
    try { const host = new URL(url).hostname; return ['naukri.com','indeed.com','indeed.co.in','linkedin.com'].some(domain => host === domain || host.endsWith('.' + domain)); }
    catch { return false; }
}
export function toApplicationUrl(url, {source = null, boardIdentifier = null, raw = {}} = {}) {
    if (/^[a-z][a-z0-9-]*$/i.test(boardIdentifier || '') && !['www','api','app'].includes(boardIdentifier.toLowerCase())) {
        if (source === 'workable' && /^[a-z0-9]{6,32}$/i.test(raw.shortcode || ''))
            return `https://apply.workable.com/${boardIdentifier}/j/${raw.shortcode}/apply/`;
        if (source === 'recruitee' && /^[a-z0-9][a-z0-9-]*$/i.test(raw.slug || ''))
            return `https://${boardIdentifier}.recruitee.com/o/${raw.slug}/c/new`;
    }
    const u = new URL(url);
    const matches = domain => u.hostname === domain || u.hostname.endsWith('.' + domain);
    if (matches('ashbyhq.com') && !u.pathname.endsWith('/application')) u.pathname = u.pathname.replace(/\/$/, '') + '/application';
    if (matches('lever.co') && !u.pathname.endsWith('/apply')) u.pathname = u.pathname.replace(/\/$/, '') + '/apply';
    if ((u.hostname === 'apply.workable.com' || u.hostname.endsWith('.recruitee.com')) && /\/j\/[^/]+\/?$/.test(u.pathname)) u.pathname = u.pathname.replace(/\/$/, '') + '/apply';
    if (u.hostname.endsWith('.recruitee.com') && /\/o\/[^/]+\/?$/.test(u.pathname)) u.pathname = u.pathname.replace(/\/$/, '') + '/c/new';
    return u.href;
}
export function isAggregatorListing(url) {
    try { const host = new URL(url).hostname; return aggregators.some(domain => host === domain || host.endsWith('.' + domain)); }
    catch { return false; }
}

/** Resolve an unambiguous employer vacancy without clicking aggregator controls. */
export async function resolveOutboundApplyUrl(page, listingUrl, { hints = [], confirmedUrl = null, readinessTimeoutMs = 8000 } = {}) {
    if (!isAggregatorListing(listingUrl)) return { status: 'DIRECT', url: listingUrl };
    let discovered;
    try {
        if (!confirmedUrl && typeof page.waitForFunction === 'function') {
            await page.waitForLoadState('load', { timeout: readinessTimeoutMs });
            // Listing content and its outbound link can hydrate after navigation.
            // A visible loading placeholder must never become a false NOT_FOUND.
            await page.waitForFunction(() => ![...document.querySelectorAll('[aria-busy="true"], [role="progressbar"], [class*="skeleton" i], .animate-pulse')]
                .some(el => el.getClientRects().length && getComputedStyle(el).visibility !== 'hidden'),
            null, { timeout: readinessTimeoutMs });
        }
        discovered = confirmedUrl ? [] : await page.evaluate(() => [...document.querySelectorAll('a[href]')].filter(el => !el.closest('nav, header, footer, aside')).map(el => ({ href: el.href, label: el.innerText || el.getAttribute('aria-label') || '' })));
    }
    catch (error) { return {status:'UNABLE_TO_VERIFY',listingUrl,reason:error.message}; }
    const links = confirmedUrl ? [{href:confirmedUrl,label:'Apply'}] : [...discovered,
        ...hints.filter(value => typeof value === 'string').map(href => ({href, label: 'Apply'}))];
    const urls = [...new Set(links.filter(link => /apply|application|company\s+(?:site|career)|careers|^https?:\/\//i.test(link.label)).map(link => {
        try {
            const u = new URL(link.href);
            if (u.protocol !== 'https:' || u.username || u.password) return null;
            if (!ats.some(domain => u.hostname === domain || u.hostname.endsWith('.' + domain))) return null;
            // Board homepages do not identify a vacancy.
            if (!/(?:\/jobs\/[^/]+|\/job\/[^/]+|\/j\/[^/]+|\/o\/[^/]+|\/[a-f0-9-]{20,}|\/\d{8,}[^/]*)(?:\/|$)/i.test(u.pathname)) return null;
            u.hash = ''; return u.href;
        } catch { return null; }
    }).filter(Boolean))];
    return urls.length === 1 ? { status: 'RESOLVED', url: urls[0], listingUrl }
        : { status: urls.length ? 'AMBIGUOUS' : 'NOT_FOUND', urls, listingUrl };
}
