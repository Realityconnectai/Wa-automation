/**
 * tests/patch-wwebjs.test.js
 *
 * Verifies that scripts/patch-wwebjs.js:
 *  1. Produces a null-safe optional-chaining guard in Client.js
 *  2. Is idempotent — running it twice gives the same result
 *
 * We work on a TEMPORARY COPY of Client.js so the real node_modules file
 * is never mutated by the test suite.
 */

'use strict';

const fs   = require('fs');
const os   = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const REAL_CLIENT = path.join(__dirname, '../node_modules/whatsapp-web.js/src/Client.js');
const PATCH_SCRIPT = path.join(__dirname, '../scripts/patch-wwebjs.js');

// Skip gracefully when node_modules/whatsapp-web.js is not installed
// (e.g. in a CI environment that only runs unit tests without npm ci).
const clientExists = fs.existsSync(REAL_CLIENT);

describe('patch-wwebjs.js', () => {
    let tmpDir;
    let tmpClient;

    beforeAll(() => {
        if (!clientExists) return;
        tmpDir    = fs.mkdtempSync(path.join(os.tmpdir(), 'patch-test-'));
        tmpClient = path.join(tmpDir, 'Client.js');
        // Copy the ORIGINAL (unpatched) Client.js — restore from git if already patched
        fs.copyFileSync(REAL_CLIENT, tmpClient);
    });

    afterAll(() => {
        // Restore the REAL Client.js to its current state (patch may have run)
        // We do NOT restore from tmpDir because the real file should keep whatever
        // state it had before the test (the test only touches tmpClient).
        if (tmpDir) {
            try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
        }
    });

    function runPatchOnCopy() {
        // Run patch-wwebjs.js but point it at our temp directory by temporarily
        // replacing node_modules/whatsapp-web.js/src/Client.js with our copy,
        // running the script, capturing output, then restoring.
        const backup = fs.readFileSync(REAL_CLIENT);
        fs.writeFileSync(REAL_CLIENT, fs.readFileSync(tmpClient));
        let stdout = '';
        try {
            stdout = execFileSync(process.execPath, [PATCH_SCRIPT], { encoding: 'utf8' });
        } finally {
            // Capture post-patch content into tmpClient, then restore backup
            fs.writeFileSync(tmpClient, fs.readFileSync(REAL_CLIENT));
            fs.writeFileSync(REAL_CLIENT, backup);
        }
        return stdout;
    }

    test('patched Client.js contains null-safe Socket?.hasSynced guard and upstream WAWebSocketModel guards', () => {
        if (!clientExists) {
            console.warn('SKIP: whatsapp-web.js not installed');
            return;
        }
        runPatchOnCopy();
        const content = fs.readFileSync(tmpClient, 'utf8');
        expect(content).toMatch(/window\.require\?\..*WAWebSocketModel.*\?\.Socket\?\.hasSynced/);
        expect(content).toMatch(/window\.require\?\.\('WAWebSocketModel'\)\?\.Socket/);
        expect(content).toContain('Network.setBypassServiceWorker');
        expect(content).toContain('this._runSafeInject = runSafeInject');
        expect(content).toContain('this._hasSyncedHandled = false;');
    });

    test('running the patch a second time is idempotent (same file content)', () => {
        if (!clientExists) {
            console.warn('SKIP: whatsapp-web.js not installed');
            return;
        }
        const contentAfterFirst  = fs.readFileSync(tmpClient, 'utf8');
        runPatchOnCopy();
        const contentAfterSecond = fs.readFileSync(tmpClient, 'utf8');
        expect(contentAfterSecond).toBe(contentAfterFirst);
    });
});
