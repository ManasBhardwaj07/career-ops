const guardedPages = new WeakSet();

// Runs in the page and through addInitScript on subsequent documents and frames.
function installInDocument() {
    const key = Symbol.for('career-ops.submit-lock');
    let lock = window[key];
    if (!lock) {
        lock = { blocked: 0, allowedForm: null, button: null, armed: false };
        const prototype = HTMLFormElement.prototype;
        const nativeSubmit = prototype.submit;
        const nativeRequestSubmit = prototype.requestSubmit;
        const canSubmit = form => lock.armed && form === lock.allowedForm;
        prototype.submit = function (...args) {
            if (canSubmit(this)) {
                lock.armed = false;
                return Reflect.apply(nativeSubmit, this, args);
            }
            lock.blocked++;
        };
        prototype.requestSubmit = function (...args) {
            if (canSubmit(this)) return Reflect.apply(nativeRequestSubmit, this, args);
            lock.blocked++;
        };
        lock.captureClick = event => {
            if (event.isTrusted && lock.button && event.composedPath().includes(lock.button)) lock.armed = true;
        };
        lock.captureSubmit = event => {
            if (canSubmit(event.target) && (!event.submitter || event.submitter === lock.button)) {
                lock.armed = false;
                return;
            }
            lock.blocked++;
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        Object.defineProperty(window, key, { value: lock });
    }
    // Reattach when Playwright replaces the document contents in a rehearsal.
    window.addEventListener('click', lock.captureClick, true);
    window.addEventListener('submit', lock.captureSubmit, true);
}

export async function installSubmitLock(page) {
    if (!guardedPages.has(page)) {
        await page.addInitScript(installInDocument);
        guardedPages.add(page);
    }
    await Promise.all(page.frames().map(async frame => {
        try {
            await frame.evaluate(installInDocument);
        } catch (error) {
            if (!frame.isDetached()) throw error;
        }
    }));
}

export async function clickAuthorizedSubmit(page, selector) {
    if (!guardedPages.has(page)) return page.click(selector);

    await page.evaluate(selector => {
        const lock = window[Symbol.for('career-ops.submit-lock')];
        const button = document.querySelector(selector);
        if (!lock || !button) throw new Error('Authorized submit control could not be armed');
        lock.button = button;
        lock.allowedForm = button.form || button.closest('form');
        lock.armed = false;
    }, selector);
    try {
        return await page.click(selector);
    } finally {
        if (!page.isClosed()) {
            await page.evaluate(() => {
                const lock = window[Symbol.for('career-ops.submit-lock')];
                if (lock) {
                    lock.button = null;
                    lock.allowedForm = null;
                    lock.armed = false;
                }
            });
        }
    }
}
