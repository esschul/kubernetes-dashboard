'use strict';

const MERGE_ATTEMPTS = 4;
const MERGE_RETRY_DELAY_MS = 3000;

function isTransientMergeError(err) {
    const text = `${err?.message || ''}\n${err?.stderr || ''}`;
    if (/cannot be cleanly created|merge conflict/i.test(text)) { return false; }
    return /base branch was modified|not mergeable|mergeable state|try the merge again/i.test(text);
}

async function retryTransientMergeErrors(run, { attempts = MERGE_ATTEMPTS, delayMs = MERGE_RETRY_DELAY_MS, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
    for (let attempt = 1; ; attempt++) {
        try {
            return await run();
        } catch (err) {
            if (attempt >= attempts || !isTransientMergeError(err)) { throw err; }
            await sleep(delayMs * attempt);
        }
    }
}

module.exports = { isTransientMergeError, retryTransientMergeErrors };
