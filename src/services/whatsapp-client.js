const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { AUTH_ROOT, CACHE_ROOT } = require('../config/paths');
const { processMessage } = require('./chatbot');
const { logMessage, updateMessageAckStatus, getSetting, setSetting } = require('./database');
const { getLinkingTracker, InstrumentedLocalAuth, getFromShape } = require('../utils/wa-linking-logger');

let wwebjsVersion = 'unknown';
try { wwebjsVersion = require('whatsapp-web.js/package.json').version; } catch (_) { }
let puppeteerVersion = 'unknown';
try { puppeteerVersion = require('puppeteer/package.json').version; } catch (_) { }

// ─── WhatsApp Web version pin (issue #201988 workaround) ────────
// WA Web builds >= 1055852612 redirect unauthenticated sessions to /login/
// where WAWebSocketModel is null, so the qr event never fires.
// We pin to a known-good build cached locally so we never silently fall
// back to the live build. Remove when upstream ships a fix.
const WA_WEB_VERSION = process.env.WA_WEB_VERSION || '2.3000.1055837054-alpha';
const WA_CACHE_DIR = path.join(__dirname, '../../assets/wa-web-cache');
const WA_CACHE_FILE = path.join(WA_CACHE_DIR, `${WA_WEB_VERSION}.html`);
(function checkWaCacheFile() {
    if (!fs.existsSync(WA_CACHE_FILE)) {
        throw new Error(
            `[WA VERSION CACHE] Missing pinned HTML: ${WA_CACHE_FILE}. ` +
            `Build '${WA_WEB_VERSION}' is required. See wwebjs/whatsapp-web.js#201988.`
        );
    }
    const crypto = require('crypto');
    const sha256 = crypto.createHash('sha256').update(fs.readFileSync(WA_CACHE_FILE)).digest('hex');
    console.log(`[WA VERSION CACHE] webVersion=${WA_WEB_VERSION} type=local path=${WA_CACHE_FILE} sha256=${sha256}`);
}());

// ─── Per-user session registry ─────────────────────────────────
// Each signed-up account gets its own isolated whatsapp-web.js Client,
// its own LocalAuth session folder, its own QR/connection state, and its
// own set of SSE listeners — so scanning a QR code for one account never
// touches another account's WhatsApp number.
const sessions = new Map(); // userId -> session state object

// Each live WhatsApp session spins up its own headless Chrome (Puppeteer)
// process, measured at roughly 150-250MB RSS each. Since signup is open
// (no email verification/CAPTCHA), a cap keeps a burst of new accounts from
// exhausting server memory/CPU. Raise via env var on a bigger box.
//
// The default is deliberately conservative (5) so that a small VPS (2GB RAM)
// survives out of the box. 5 sessions × ~250MB = ~1.25GB, leaving headroom
// for Node itself, the OS, and Caddy. Set MAX_CONCURRENT_WHATSAPP_SESSIONS
// higher on a box with more RAM (rough guide: (total_RAM_GB - 1) × 3).
const rawCap = parseInt(process.env.MAX_CONCURRENT_WHATSAPP_SESSIONS, 10);
const MAX_CONCURRENT_SESSIONS = (Number.isFinite(rawCap) && rawCap >= 1) ? rawCap : 5;

// SSE connections are long-lived: each holds a socket, a file descriptor and
// a heartbeat timer for as long as the browser stays open. Without a cap, one
// account opening tabs in a loop exhausts file descriptors for the whole
// process — which takes down the API for every tenant, not just theirs.
const MAX_SSE_CLIENTS_PER_USER = parseInt(process.env.MAX_SSE_CLIENTS_PER_USER, 10) || 5;
const MAX_SSE_CLIENTS_TOTAL = parseInt(process.env.MAX_SSE_CLIENTS_TOTAL, 10) || 250;

// WhatsApp session auth folders live under AUTH_ROOT, which is part of
// PERSIST_ROOT (see src/config/paths.js). This keeps sessions on the same
// mounted disk as the database so a redeploy doesn't log every tenant out.

// ─── Session Hibernation (opt-in) ─────────────────────────────
// By default sessions are kept alive indefinitely. Sessions reconnect
// automatically on server restart via resumeExistingSessions() in server.js.
//
// On very low-RAM servers (1GB t3.micro), enable hibernation to free Chrome
// RAM for idle users. Set ENABLE_SESSION_HIBERNATION=true in .env.
// Default: 2 hours. Override with SESSION_IDLE_TIMEOUT_MS.
const HIBERNATION_ENABLED = process.env.ENABLE_SESSION_HIBERNATION === 'true';
const rawIdleMs = parseInt(process.env.SESSION_IDLE_TIMEOUT_MS, 10);
const SESSION_IDLE_TIMEOUT_MS = (Number.isFinite(rawIdleMs) && rawIdleMs >= 60000)
    ? rawIdleMs
    : 2 * 60 * 60 * 1000; // 2 hours

let totalSseClients = 0;

function countActiveSessions() {
    let n = 0;
    const now = Date.now();
    for (const s of sessions.values()) {
        if (s.isInitializing && s.startedAt && (now - s.startedAt > 300000)) {
            s.isInitializing = false;
        }
        if (s.client || s.isInitializing) n++;
    }
    return n;
}

/**
 * Filesystem path for one account's saved WhatsApp login.
 *
 * userId is forced through Number() and asserted to be a positive integer
 * before it can reach path.join. Without that, a caller passing "../../etc"
 * would build a path outside the auth root — and this value comes from a
 * route parameter in some call paths. Every caller happens to be internal
 * today; this makes it safe regardless of who calls it next.
 */
const LIFECYCLE_STATES = Object.freeze({
    UNINITIALIZED: 'UNINITIALIZED',
    INITIALIZING: 'INITIALIZING',
    QR_REQUIRED: 'QR_REQUIRED',
    AUTHENTICATING: 'AUTHENTICATING',
    AUTHENTICATED: 'AUTHENTICATED',
    SYNCING: 'SYNCING',
    READY: 'READY',
    DEGRADED: 'DEGRADED',
    RECOVERING: 'RECOVERING',
    AUTH_REQUIRED: 'AUTH_REQUIRED',
    LOGGED_OUT: 'LOGGED_OUT',
    STOPPED: 'STOPPED',
    ERROR: 'ERROR'
});

function transitionState(userId, s, nextState, trigger, extra = {}) {
    if (!s) return;
    const prevState = s.connectionState || LIFECYCLE_STATES.UNINITIALIZED;
    s.connectionState = nextState;
    const tracker = userId ? getLinkingTracker(userId) : null;
    if (tracker && prevState !== nextState) {
        tracker.log('STATE_TRANSITION', `from=${prevState} to=${nextState} trigger=${trigger}`);
    }
    if (process.env.NODE_ENV !== 'test' && prevState !== nextState) {
        console.log(JSON.stringify({
            event: 'WA_LIFECYCLE_TRANSITION',
            timestamp: new Date().toISOString(),
            userId: Number(userId),
            clientGen: s.gen,
            prevState,
            currentState: nextState,
            trigger,
            browserPid: s.browserPid || null,
            ...extra
        }));
    }
}

function logBrowserRestart({ userId, gen, initiatedBy, fn, reason, browserHealthy, nonDestructiveAttempted, authPreserved = true }) {
    console.warn(JSON.stringify({
        event: 'WA_BROWSER_RESTART_SCHEDULED',
        timestamp: new Date().toISOString(),
        userId: Number(userId),
        clientGen: gen,
        initiatedBy,
        fn,
        reason,
        browserHealthy: Boolean(browserHealthy),
        nonDestructiveAttempted: Boolean(nonDestructiveAttempted),
        authPreserved: Boolean(authPreserved)
    }));
}

async function inspectPageHealth(page) {
    let evalTimeoutHandle = null;
    try {
        return await Promise.race([
            page.evaluate(() => ({
                docToken: window.__rcDocToken || null,
                timeOrigin: window.performance?.timeOrigin || 0,
                readyState: document.readyState,
                hasStore: Boolean(window.Store && (window.Store.AppState || window.Store.Chat)),
                hasWWebJS: typeof window.WWebJS !== 'undefined',
                socketConnected: window.require?.('WAWebSocketModel')?.Socket?.state === 'CONNECTED'
            })),
            new Promise((_, rej) => {
                evalTimeoutHandle = setTimeout(() => rej(new Error('nav eval timeout')), 3000);
            })
        ]);
    } finally {
        if (evalTimeoutHandle) clearTimeout(evalTimeoutHandle);
    }
}

/**
 * Detects post-ready WhatsApp Web reloads and distinguishes benign SPA navigations.
 *
 * Level 1 (Observe): Verify whether navigation is a benign SPA pushState/replaceState
 * or a genuine document reload, ignoring child-frame navigations.
 * Level 2 (Supported in-place recovery): On a genuine reload, allow whatsapp-web.js's
 * patched framenavigated -> inject() to re-inject on the existing healthy browser
 * instead of immediately destroying Chrome.
 * Level 3/4 (Controlled restart): Only restart Chrome if the page is closed or
 * fails to recover within the grace window.
 */
async function handlePageNavigation(userId, s, url, frame) {
    if (!s || s.destroyed || s.userDisconnected || s.restartTimer || !s.isConnected) {
        return;
    }
    // Ignore child iframe navigations
    if (frame && s.client?.pupPage && typeof s.client.pupPage.mainFrame === 'function') {
        try {
            if (frame !== s.client.pupPage.mainFrame()) return;
        } catch (_) { }
    }
    // If navigation URL is logout page, let disconnected/logout handler take it
    if (url && (url.includes('post_logout=1') || url.includes('/logout'))) {
        return;
    }
    // Prevent overlapping verifications or multiple restart timers from rapid navigation events
    if (s.isVerifyingNavigation) {
        return;
    }
    s.isVerifyingNavigation = true;
    const currentGen = s.gen;
    const tracker = getLinkingTracker(userId);

    try {
        let attempts = 0;
        const maxAttempts = 3;
        let lastErr = null;
        let docFacts = null;

        while (attempts < maxAttempts) {
            attempts++;
            if (!s || s.destroyed || s.userDisconnected || s.restartTimer || s.gen !== currentGen) {
                return;
            }
            if (!s.client || !s.client.pupPage || s.client.pupPage.isClosed()) {
                console.warn(`⚠️ [user ${userId}] WhatsApp page closed during navigation — scheduling restart.`);
                s.isConnected = false;
                transitionState(userId, s, LIFECYCLE_STATES.DEGRADED, 'nav_page_closed');
                tracker.log('NAV_CONFIRMED_FAILURE', `url="${url || ''}" reason="page_closed"`);
                clearTimers(s);
                logBrowserRestart({
                    userId,
                    gen: currentGen,
                    initiatedBy: 'handlePageNavigation',
                    fn: 'scheduleRestart',
                    reason: 'page_closed_during_navigation',
                    browserHealthy: false,
                    nonDestructiveAttempted: false,
                    authPreserved: true
                });
                s.restartSchedulingPromise = scheduleRestart(userId, 2000, 'nav_reload');
                s.restartSchedulingPromise.catch(err => console.error(JSON.stringify({ event: 'WA_RESTART_SCHEDULE_FAILED', userId, message: String(err?.message || err).slice(0, 300) })));
                return;
            }

            try {
                docFacts = await inspectPageHealth(s.client.pupPage);
                lastErr = null;
                break;
            } catch (evalErr) {
                lastErr = evalErr;
                const msg = evalErr.message || '';
                if (msg.includes('Target closed') || msg.includes('Session closed')) {
                    break;
                }
                await new Promise(r => setTimeout(r, 600));
            }
        }

        if (s.gen !== currentGen || s.destroyed || s.userDisconnected || s.restartTimer) {
            return;
        }

        if (!docFacts) {
            console.warn(`⚠️ [user ${userId}] WhatsApp navigation verification failed (${lastErr?.message}) — scheduling restart.`);
            s.isConnected = false;
            transitionState(userId, s, LIFECYCLE_STATES.DEGRADED, 'nav_eval_failed');
            tracker.log('NAV_CONFIRMED_FAILURE', `url="${url || ''}" error="${(lastErr?.message || 'eval_failed').slice(0, 150)}"`);
            clearTimers(s);
            logBrowserRestart({
                userId,
                gen: currentGen,
                initiatedBy: 'handlePageNavigation',
                fn: 'scheduleRestart',
                reason: lastErr?.message || 'nav_eval_failed',
                browserHealthy: false,
                nonDestructiveAttempted: true,
                authPreserved: true
            });
            s.restartSchedulingPromise = scheduleRestart(userId, 2000, 'nav_reload');
            s.restartSchedulingPromise.catch(err => console.error(JSON.stringify({ event: 'WA_RESTART_SCHEDULE_FAILED', userId, message: String(err?.message || err).slice(0, 300) })));
            return;
        }

        const isSameDocToken = Boolean(s.docToken && docFacts.docToken && s.docToken === docFacts.docToken);
        const isSameTimeOrigin = Boolean(s.docTimeOrigin && docFacts.timeOrigin && Math.abs(s.docTimeOrigin - docFacts.timeOrigin) < 2);

        let clientState = null;
        let stateTimeoutHandle = null;
        try {
            clientState = await Promise.race([
                s.client.getState(),
                new Promise((_, rej) => {
                    stateTimeoutHandle = setTimeout(() => rej(new Error('timeout')), 5000);
                })
            ]);
        } catch (_) {
        } finally {
            if (stateTimeoutHandle) clearTimeout(stateTimeoutHandle);
        }

        const isHealthy = docFacts.socketConnected || clientState === 'CONNECTED';

        if (isSameDocToken || isSameTimeOrigin || isHealthy) {
            // Benign SPA navigation (history.pushState, replaceState, route switch)
            if (!s.docToken && docFacts.docToken) s.docToken = docFacts.docToken;
            if (!s.docTimeOrigin && docFacts.timeOrigin) s.docTimeOrigin = docFacts.timeOrigin;
            tracker.log('NAV_BENIGN_SPA', `url="${url || ''}" docMatch=${Boolean(isSameDocToken || isSameTimeOrigin)} state="${clientState || (docFacts.socketConnected ? 'CONNECTED' : 'unknown')}"`);
            return;
        }

        // Genuine document reload detected: Level 2 non-destructive in-place recovery
        const recoveryWaitMs = process.env.NODE_ENV === 'test'
            ? (Number(process.env.WA_NAV_RECOVERY_WAIT_MS) || 0)
            : (Number(process.env.WA_NAV_RECOVERY_WAIT_MS) || 25000);

        if (recoveryWaitMs > 0) {
            s.isConnected = false;
            s.isRecoveringNavigation = true;
            transitionState(userId, s, LIFECYCLE_STATES.RECOVERING, 'nav_reload_in_place');
            tracker.log('NAV_RELOAD_RECOVERY_WAIT', `url="${url || ''}" waitMs=${recoveryWaitMs}`);
            broadcastSSE(userId, { type: 'reconnecting', error: 'WhatsApp Web reloaded; recovering session…' });

            const deadline = Date.now() + recoveryWaitMs;
            let nudgeAttempted = false;
            while (Date.now() < deadline) {
                await new Promise(r => setTimeout(r, 2000));
                if (!s || s.destroyed || s.userDisconnected || s.restartTimer || s.gen !== currentGen) {
                    return;
                }
                if (s.isConnected) {
                    s.isRecoveringNavigation = false;
                    tracker.log('NAV_IN_PLACE_RECOVERED', 'via=ready_event');
                    return;
                }
                if (!s.client || !s.client.pupPage || s.client.pupPage.isClosed()) {
                    break;
                }
                try {
                    const facts = await inspectPageHealth(s.client.pupPage);
                    if (facts.socketConnected && facts.hasWWebJS && facts.hasStore) {
                        s.docToken = facts.docToken || s.docToken;
                        s.docTimeOrigin = facts.timeOrigin || s.docTimeOrigin;
                        s.isConnected = true;
                        s.isRecoveringNavigation = false;
                        s.crashCount = 0;
                        s.lastError = null;
                        transitionState(userId, s, LIFECYCLE_STATES.READY, 'nav_in_place_recovered');
                        tracker.log('NAV_IN_PLACE_RECOVERED', 'via=page_health_poll');
                        broadcastSSE(userId, { type: 'ready', phone: s.client.info?.wid?.user || 'unknown' });
                        return;
                    }
                    if (!nudgeAttempted && facts.socketConnected && !facts.hasWWebJS && (Date.now() + 10000 >= deadline)) {
                        nudgeAttempted = true;
                        tracker.log('NAV_RECOVERY_NUDGE_INJECT');
                        try {
                            if (typeof s.client._runSafeInject === 'function') {
                                await s.client._runSafeInject(1);
                            } else if (typeof s.client.inject === 'function') {
                                await s.client.inject();
                            }
                        } catch (_) { }
                    }
                } catch (_) { }
            }
            s.isRecoveringNavigation = false;
        }

        // Genuine document reload failed to recover in-place -> Level 3/4 controlled restart
        console.warn(`🔄 [user ${userId}] WhatsApp Web genuine document reload detected (tokenMatch=${Boolean(isSameDocToken)}, hasStore=${docFacts.hasStore}) — scheduling clean restart.`);
        s.isConnected = false;
        transitionState(userId, s, LIFECYCLE_STATES.DEGRADED, 'nav_reload_unrecovered');
        tracker.log('NAV_RELOAD_DETECTED', `url="${url || ''}" tokenMatch=${Boolean(isSameDocToken)} hasStore=${docFacts.hasStore} socketConnected=${docFacts.socketConnected}`);
        clearTimers(s);
        logBrowserRestart({
            userId,
            gen: currentGen,
            initiatedBy: 'handlePageNavigation',
            fn: 'scheduleRestart',
            reason: 'nav_reload_unrecovered',
            browserHealthy: Boolean(s.client?.pupPage && !s.client.pupPage.isClosed()),
            nonDestructiveAttempted: recoveryWaitMs > 0,
            authPreserved: true
        });
        s.restartSchedulingPromise = scheduleRestart(userId, 2000, 'nav_reload');
        s.restartSchedulingPromise.catch(err => console.error(JSON.stringify({ event: 'WA_RESTART_SCHEDULE_FAILED', userId, message: String(err?.message || err).slice(0, 300) })));
    } finally {
        s.isRecoveringNavigation = false;
        s.isVerifyingNavigation = false;
    }
}

function authDataPath(userId) {
    const id = Number(userId);
    if (!Number.isSafeInteger(id) || id <= 0) {
        throw new Error('authDataPath requires a positive integer user id');
    }
    return path.join(AUTH_ROOT, `user_${id}`);
}

function newSessionState() {
    return {
        client: null,
        currentQR: null,
        isConnected: false,
        connectionState: 'DISCONNECTED',
        lastConnectedAt: null,
        lastDisconnectedAt: null,
        lastDisconnectReason: null,
        lastMessageReceivedAt: null,
        lastMessageSentAt: null,
        sseClients: [],
        keepAliveTimer: null,
        watchdogTimer: null,
        hibernationTimer: null,
        initWatchdog: null,
        syncWatchdog: null,
        cooldownRecoveryTimer: null,
        isInitializing: false,
        isQueuedForInit: false,
        gen: 0,
        restartTimer: null,
        crashCount: 0,
        lastCrashTime: Date.now(),
        lastError: null,
        startedAt: null,
        destroyed: false,
        userDisconnected: false,
        browserPid: null,
        transientKeepAliveFailures: 0,
        nonConnectedCount: 0,
        // Hibernation: tracks last message activity to decide when to free Chrome.
        lastActivityAt: Date.now(),
        isHibernated: false,
        qrTimeout: null,
        staleConnectedSince: null,
        lastLiveStateCheck: 0,
        isCheckingLiveState: false,
        docToken: null,
        docTimeOrigin: null,
        isVerifyingNavigation: false,
        isRecoveringNavigation: false,
        isCheckingKeepAlive: false,
        syncStartedAt: null,
        lastSyncProgressPercent: null,
        lastSyncProgressAt: null,
        upstreamRateLimitedAt: null,
        upstreamRetryAfterMs: 0,
        upstreamRateLimitedUntil: 0,
        manualRateLimitAttemptAt: null,
        reliabilityStateLoaded: false,
        reliabilityWriteVersion: 0,
        reliabilityWriteChain: Promise.resolve(),
        // These promises make asynchronous lifecycle work observable without
        // making callers assume persistence is synchronous.
        readyPersistencePromise: Promise.resolve(),
        restartSchedulingPromise: Promise.resolve()
    };
}

function getSession(userId, createIfMissing = true) {
    if (!sessions.has(userId) && createIfMissing) {
        const s = newSessionState();
        s.userId = Number(userId);
        sessions.set(userId, s);
    }
    const s = sessions.get(userId);
    if (s && !s.userId) s.userId = Number(userId);
    return s;
}

function forceKillProcessTree(pid) {
    if (!pid || typeof pid !== 'number') return;
    try {
        if (process.platform === 'win32') {
            const { execSync } = require('child_process');
            execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
        } else {
            process.kill(-pid, 'SIGKILL');
        }
    } catch (_) {
        // Process may already be dead
    }
}

// ─── Stale lock-file cleanup ──────────────────────────────────
// If Chrome crashes it leaves lock files that block the next launch.
function clearStaleLocks(userId) {
    const authDir = authDataPath(userId);
    const lockFiles = ['SingletonLock', 'SingletonCookie', 'SingletonSocket', 'DevToolsActivePort', 'lockfile', 'LOCK'];
    try {
        if (!fs.existsSync(authDir)) return;
        const cleanRecursive = (dir) => {
            try {
                for (const item of fs.readdirSync(dir)) {
                    const p = path.join(dir, item);
                    try {
                        const st = fs.lstatSync(p);
                        if (lockFiles.includes(item)) {
                            fs.rmSync(p, { force: true });
                        } else if (st.isDirectory()) {
                            cleanRecursive(p);
                        }
                    } catch (_) { }
                }
            } catch (_) { }
        };
        cleanRecursive(authDir);
    } catch (e) {
        // Auth dir may not exist yet on first run — that's fine
    }
}

// ─── SSE broadcast (scoped to one user's listeners) ────────────
/**
 * Writes an event to one account's listeners only.
 *
 * The tenant scoping is the security property: a QR code is a login
 * credential for a WhatsApp account, so broadcasting to the wrong listener
 * list would hand one customer the ability to attach their phone to another
 * customer's session. Events are looked up by userId and never iterate the
 * whole registry.
 */
function broadcastSSE(userId, data) {
    const s = getSession(userId, false);
    if (!s) return;
    const payload = `data: ${JSON.stringify(data)}\n\n`;
    const dead = [];
    for (const c of s.sseClients) {
        try {
            c.res.write(payload);
        } catch (e) {
            dead.push(c);
        }
    }
    if (dead.length) {
        for (const c of dead) removeSseClient(s, c);
    }
}

function removeSseClient(s, client) {
    const idx = s.sseClients.indexOf(client);
    if (idx === -1) return;
    s.sseClients.splice(idx, 1);
    totalSseClients = Math.max(0, totalSseClients - 1);
    if (client.heartbeat) clearInterval(client.heartbeat);
    try { client.res.end(); } catch (e) { /* already gone */ }
}

// ─── Timers ───────────────────────────────────────────────────
function clearTimers(s) {
    const tracker = s?.userId ? getLinkingTracker(s.userId) : null;
    if (s.keepAliveTimer) { clearInterval(s.keepAliveTimer); s.keepAliveTimer = null; tracker?.logTimer('keepAlive', 'cleared'); }
    if (s.watchdogTimer) { clearInterval(s.watchdogTimer); s.watchdogTimer = null; tracker?.logTimer('watchdog', 'cleared'); }
    if (s.restartTimer) { clearTimeout(s.restartTimer); s.restartTimer = null; tracker?.logTimer('restartTimer', 'cleared'); }
    if (s.hibernationTimer) { clearTimeout(s.hibernationTimer); s.hibernationTimer = null; tracker?.logTimer('hibernation', 'cleared'); }
    if (s.initWatchdog) { clearTimeout(s.initWatchdog); s.initWatchdog = null; tracker?.logTimer('initWatchdog', 'cleared'); }
    if (s.syncWatchdog) { clearTimeout(s.syncWatchdog); s.syncWatchdog = null; tracker?.logTimer('syncWatchdog', 'cleared'); }
    if (s.cooldownRecoveryTimer) { clearTimeout(s.cooldownRecoveryTimer); s.cooldownRecoveryTimer = null; tracker?.logTimer('cooldownRecoveryTimer', 'cleared'); }
    if (s.qrTimeout) { clearTimeout(s.qrTimeout); s.qrTimeout = null; tracker?.logTimer('qrTimeout', 'cleared'); }
}

// ─── Session Hibernation ──────────────────────────────────────
/**
 * Schedules (or re-arms) the idle hibernation timer for one session.
 *
 * Called after every inbound/outbound message activity, and cancelled when
 * a user opens the dashboard (SSE client connects). If the timer fires it
 * means the user has been genuinely idle: no messages AND no open tab.
 */
function armHibernationTimer(userId) {
    if (!HIBERNATION_ENABLED) return; // disabled by default — keep Chrome alive always
    const s = getSession(userId, false);
    if (!s) return;
    // Don't hibernate if user explicitly disconnected or session is not live.
    if (s.destroyed || s.userDisconnected || !s.isConnected) return;
    if (s.hibernationTimer) { clearTimeout(s.hibernationTimer); }
    s.hibernationTimer = setTimeout(async () => {
        s.hibernationTimer = null;
        const now = Date.now();
        // Final gate: only hibernate if still no SSE watchers and still idle.
        if (s.sseClients.length > 0) return;
        if (now - s.lastActivityAt < SESSION_IDLE_TIMEOUT_MS - 5000) return;
        if (!s.isConnected || s.destroyed || s.userDisconnected) return;
        console.log(`💤 [user ${userId}] Session idle for ${(SESSION_IDLE_TIMEOUT_MS / 60000).toFixed(0)} min — hibernating Chrome to free RAM.`);
        s.isHibernated = true;
        clearTimers(s);
        await safeDestroyClient(s);
        s.isConnected = false;
        s.isInitializing = false;
        s.currentQR = null;
        // Do NOT set s.destroyed or s.userDisconnected — auth stays on disk
        // and initWhatsAppClient() will revive the session on next open.
        console.log(`💤 [user ${userId}] Hibernated. Auth saved; will resume on next activity.`);
    }, SESSION_IDLE_TIMEOUT_MS);
    s.hibernationTimer.unref?.();
}

// ─── Safe client destroy ──────────────────────────────────────
async function safeDestroyClient(s) {
    s.isInitializing = false;
    if (s.initWatchdog) { clearTimeout(s.initWatchdog); s.initWatchdog = null; }
    if (!s.client) return;
    const c = s.client;
    s.client = null;

    let pid = s.browserPid;
    try {
        if (!pid && c.pupBrowser?.process) {
            pid = c.pupBrowser.process()?.pid;
        }
    } catch (_) { }
    s.browserPid = null;

    // Detach listeners before destroying to prevent teardown events from triggering restarts
    try { c.removeAllListeners(); } catch (e) { /* non-fatal */ }

    let destroyedCleanly = false;
    let destroyTimeout;
    try {
        await Promise.race([
            Promise.resolve().then(() => c.destroy()),
            new Promise((_, rej) => {
                destroyTimeout = setTimeout(() => rej(new Error('destroy timeout')), 4000);
            })
        ]);
        destroyedCleanly = true;
    } catch (e) {
        console.warn('⚠️ client.destroy() warning (non-fatal):', e.message?.split('\n')[0]);
        try {
            if (c.pupBrowser && typeof c.pupBrowser.close === 'function') {
                await c.pupBrowser.close().catch(() => { });
            }
        } catch (_) { }
    } finally {
        if (destroyTimeout !== undefined) clearTimeout(destroyTimeout);
    }

    if (pid && (!destroyedCleanly || process.platform === 'win32')) {
        forceKillProcessTree(pid);
    }
}

// ─── Exponential back-off restart ────────────────────────────
/**
 * Schedules a reconnect with backoff.
 *
 * The backoff is what stops a permanently broken session (revoked auth,
 * missing Chrome, a WhatsApp protocol change) from becoming a tight restart
 * loop that spawns a browser process every few seconds and pins a CPU core.
 * Growth is per crash rather than per three crashes as before, and it stops
 * entirely after MAX_CRASHES_BEFORE_GIVING_UP — retrying forever is not
 * resilience when the cause needs a human.
 */
const MAX_CRASHES_BEFORE_GIVING_UP = 10;
const MAX_RESTART_DELAY_MS = 15 * 60 * 1000;
const UPSTREAM_RATE_LIMIT_COOLDOWN_MS = 30 * 60 * 1000;

function isWhatsAppHost(host) {
    const normalized = String(host || '').toLowerCase().split(':')[0];
    return normalized === 'whatsapp.com' || normalized.endsWith('.whatsapp.com');
}

function parseRetryAfterMs(value, now = Date.now()) {
    if (!value) return 0;
    const seconds = Number(value);
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const dateMs = Date.parse(value);
    return Number.isFinite(dateMs) ? Math.max(0, dateMs - now) : 0;
}

function hasActiveUpstreamRateLimit(s, now = Date.now()) {
    return Boolean(
        (s?.upstreamRateLimitedUntil && s.upstreamRateLimitedUntil > now) ||
        (s?.upstreamRateLimitedAt && now - s.upstreamRateLimitedAt < UPSTREAM_RATE_LIMIT_COOLDOWN_MS)
    );
}

function recordUpstreamRateLimit(s, details) {
    const now = Date.now();
    s.upstreamRateLimitedAt = now;
    s.upstreamRetryAfterMs = parseRetryAfterMs(details.retryAfter, now);
    s.upstreamRateLimitedUntil = Math.max(
        s.upstreamRateLimitedUntil || 0,
        now + UPSTREAM_RATE_LIMIT_COOLDOWN_MS,
        now + s.upstreamRetryAfterMs
    );
}

async function hydrateReliabilityState(userId, s) {
    try {
        const [rateLimitedUntil, crashCount] = await Promise.all([
            getSetting(userId, 'upstream_rate_limited_until'),
            getSetting(userId, 'wa_crash_count')
        ]);
        const until = Number(rateLimitedUntil);
        if (Number.isFinite(until) && until > 0) {
            s.upstreamRateLimitedUntil = until;
            if (until > Date.now()) s.upstreamRateLimitedAt = until - UPSTREAM_RATE_LIMIT_COOLDOWN_MS;
        }
        const persistedCrashCount = Number(crashCount);
        if (Number.isSafeInteger(persistedCrashCount) && persistedCrashCount >= 0) {
            s.crashCount = Math.max(s.crashCount, persistedCrashCount);
        }
        s.reliabilityStateLoaded = true;
        return true;
    } catch (err) {
        s.reliabilityStateLoaded = false;
        s.lastError = 'WhatsApp reliability state could not be loaded. Automatic connection is deferred.';
        console.error(JSON.stringify({ event: 'WA_RELIABILITY_READ_FAILED', userId, message: String(err?.message || err).slice(0, 300) }));
        broadcastSSE(userId, { type: 'error', data: s.lastError });
        return false;
    }
}

function persistReliabilityState(userId, s, reason, { allowDestroyed = false } = {}) {
    const version = ++s.reliabilityWriteVersion;
    const crashCount = s.crashCount;
    const rateLimitedUntil = s.upstreamRateLimitedUntil > Date.now() ? s.upstreamRateLimitedUntil : 0;
    s.reliabilityWriteChain = s.reliabilityWriteChain.catch(() => { }).then(async () => {
        if (version !== s.reliabilityWriteVersion || (s.destroyed && !allowDestroyed)) return false;
        try {
            await setSetting(userId, 'wa_crash_count', String(crashCount));
            if (version !== s.reliabilityWriteVersion || (s.destroyed && !allowDestroyed)) return false;
            await setSetting(userId, 'upstream_rate_limited_until', String(rateLimitedUntil));
            return true;
        } catch (err) {
            s.reliabilityStateLoaded = false;
            s.lastError = 'WhatsApp reliability state could not be saved. Automatic connection is deferred.';
            console.error(JSON.stringify({ event: 'WA_RELIABILITY_WRITE_FAILED', userId, reason, message: String(err?.message || err).slice(0, 300) }));
            clearTimers(s);
            broadcastSSE(userId, { type: 'error', data: s.lastError });
            return false;
        }
    });
    return s.reliabilityWriteChain;
}

async function scheduleRestart(userId, baseDelayMs = 8000, failureClass = null) {
    const s = getSession(userId);
    if (s.destroyed || s.userDisconnected) return; // deliberately torn down or disconnected; do not resurrect
    if (!s.reliabilityStateLoaded) {
        console.error(JSON.stringify({ event: 'WA_RESTART_DEFERRED_RELIABILITY_STATE_UNAVAILABLE', userId }));
        return;
    }
    clearTimers(s);
    s.isConnected = false;
    s.isInitializing = false;

    s.crashCount++;
    s.lastCrashTime = Date.now();
    // Persist before the circuit-breaker return so a container restart cannot
    // turn failure #11 back into a fresh attempt.
    const reliabilitySaved = await persistReliabilityState(userId, s, 'restart');
    if (!reliabilitySaved || s.destroyed || s.userDisconnected) return;

    if (s.crashCount > MAX_CRASHES_BEFORE_GIVING_UP) {
        s.lastError = `Stopped reconnecting after ${s.crashCount - 1} consecutive failures.`;
        console.error(`❌ [user ${userId}] ${s.lastError} Reconnect manually from the dashboard.`);
        broadcastSSE(userId, {
            type: 'error',
            data: 'WhatsApp could not reconnect after several attempts. Click Connect to try again.'
        });
        return;
    }

    // At least 60s, then doubles per failure and caps at 15 minutes. Jitter
    // is applied before the cap so it cannot push a retry past the ceiling.
    // This prevents a WhatsApp-side outage from making sessions retry in
    // lockstep and hammer both WhatsApp and this server at the same instant.
    const isFastReload = failureClass === 'nav_reload' && s.crashCount <= 2;
    const base = isFastReload ? Math.max(1000, Math.min(baseDelayMs, 5000)) : Math.max(baseDelayMs, 60000);
    const backoff = isFastReload
        ? base
        : Math.min(Math.round(base * Math.pow(2, s.crashCount - 1) * (0.75 + Math.random() * 0.5)), MAX_RESTART_DELAY_MS);
    const rateLimited = failureClass === 'upstream_rate_limited' || hasActiveUpstreamRateLimit(s);
    if (rateLimited) {
        s.upstreamRateLimitedUntil = Math.max(
            s.upstreamRateLimitedUntil || 0,
            Date.now() + UPSTREAM_RATE_LIMIT_COOLDOWN_MS,
            Date.now() + (s.upstreamRetryAfterMs || 0)
        );
    }
    const rateLimitSaved = await persistReliabilityState(userId, s, 'rate_limited_restart');
    if (!rateLimitSaved || s.destroyed || s.userDisconnected) return;
    const delay = rateLimited
        ? Math.max(backoff, s.upstreamRetryAfterMs || 0, UPSTREAM_RATE_LIMIT_COOLDOWN_MS)
        : backoff;
    console.log(`🔄 [user ${userId}] Scheduling WhatsApp restart in ${(delay / 1000).toFixed(0)}s (failure #${s.crashCount})...`);

    const tracker = getLinkingTracker(userId);
    tracker.logTimer('restartTimer', 'armed', `${delay}ms class=${rateLimited ? 'upstream_rate_limited' : 'generic'}`);

    broadcastSSE(userId, { type: 'reconnecting', error: s.lastError || 'Reconnecting WhatsApp session…' });
    if (rateLimited) {
        broadcastSSE(userId, {
            type: 'rate_limited',
            data: 'WhatsApp is temporarily rate limiting this server. A retry has been scheduled.'
        });
    }

    s.restartTimer = setTimeout(async () => {
        s.restartTimer = null;
        tracker.logTimer('restartTimer', 'fired');
        if (s.destroyed || s.userDisconnected) return;
        await safeDestroyClient(s);
        if (s.destroyed || s.userDisconnected) return;
        s.isInitializing = false;
        await initWhatsAppClient(userId);
    }, delay);
    s.restartTimer.unref?.();
}

function scheduleCooldownRecovery(userId, until) {
    const s = getSession(userId);
    if (s.destroyed || s.userDisconnected || !s.reliabilityStateLoaded || s.cooldownRecoveryTimer) return;
    const delay = Math.max(0, Number(until) - Date.now());
    s.upstreamRateLimitedUntil = Number(until);
    const tracker = getLinkingTracker(userId);
    tracker.logTimer('cooldownRecoveryTimer', 'armed', `${delay}ms`);
    s.cooldownRecoveryTimer = setTimeout(async () => {
        s.cooldownRecoveryTimer = null;
        tracker.logTimer('cooldownRecoveryTimer', 'fired');
        if (s.destroyed || s.userDisconnected) return;
        try {
            await initWhatsAppClient(userId);
        } catch (err) {
            console.error(JSON.stringify({ event: 'WA_COOLDOWN_RECOVERY_FAILED', userId, message: String(err?.message || err).slice(0, 300) }));
        }
    }, delay);
    s.cooldownRecoveryTimer.unref?.();
}

// ─── Initialization Queue ───────────────────────────────────────
const initQueue = [];
let isInitializingAnyClient = false;

async function processInitQueue() {
    if (isInitializingAnyClient || initQueue.length === 0) return;
    isInitializingAnyClient = true;

    const { userId, client, gen } = initQueue.shift();
    const s = getSession(userId, false);
    const tracker = getLinkingTracker(userId);
    tracker.log('QUEUE_DISPATCHED');

    if (!s || s.gen !== gen || s.destroyed || s.userDisconnected || s.client !== client) {
        if (s && s.gen === gen) s.isQueuedForInit = false;
        isInitializingAnyClient = false;
        setTimeout(processInitQueue, 100);
        return;
    }
    s.isQueuedForInit = false;

    console.log(`⏳ [user ${userId}] Initializing WhatsApp Web client (from queue)...`);
    let initializeTimeout;
    try {
        await Promise.race([
            Promise.resolve().then(() => client.initialize()),
            new Promise((_, rej) => {
                initializeTimeout = setTimeout(() => rej(new Error('client.initialize timed out after 90s')), 90000);
            })
        ]);
        try {
            if (client.pupBrowser?.process()?.pid) {
                s.browserPid = client.pupBrowser.process().pid;
            }
        } catch (_) { }
    } catch (err) {
        if (s.gen !== gen) return;
        const msg = err && err.message ? err.message : String(err);
        console.error(`❌ [user ${userId}] client.initialize() error:`, msg);
        s.isInitializing = false;
        const failureClass = hasActiveUpstreamRateLimit(s)
            ? 'upstream_rate_limited'
            : (/execution context was destroyed|most likely because of a navigation|detached frame/i.test(msg)
                ? 'nav_reload'
                : 'generic');
        s.lastError = failureClass === 'upstream_rate_limited'
            ? 'WhatsApp is temporarily rate limiting this server. A retry has been scheduled.'
            : `WhatsApp launch error: ${msg.split('\n')[0]}`;
        await safeDestroyClient(s);
        if (s.gen !== gen || s.destroyed || s.userDisconnected) return;
        clearStaleLocks(userId);
        broadcastSSE(userId, { type: 'error', data: s.lastError });
        await scheduleRestart(userId, failureClass === 'nav_reload' ? 2000 : 12000, failureClass);
    } finally {
        if (initializeTimeout !== undefined) clearTimeout(initializeTimeout);
        isInitializingAnyClient = false;
        // Wait 3 seconds before allowing the next client to initialize.
        setTimeout(processInitQueue, 3000);
    }
}

// ─── Main init (per user) ───────────────────────────────────────
/**
 * Starts (or reuses) one account's WhatsApp client.
 *
 * Returns { accepted: boolean, reason? } rather than throwing, so a route can
 * answer 503 when the server is at its session cap instead of reporting a
 * capacity limit as a 500.
 */
function setMockAllowedForTesting(allowed) {
    if (process.env.NODE_ENV !== 'test') {
        throw new Error('setMockAllowedForTesting can only be called in test environment');
    }
    global.__ALLOW_MOCKED_WHATSAPP_IN_TESTS = Boolean(allowed);
}

async function initWhatsAppClient(userId, options = {}) {
    userId = Number(userId);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
        throw new Error('initWhatsAppClient requires a positive integer userId');
    }

    // Safety guard: tests must never launch a real, browser-backed WhatsApp client.
    // In test environment, clients are only permitted if:
    // 1) The client library is confirmed to be an in-memory FakeClient mock (never real Puppeteer/Chrome).
    // 2) On guarded databases (ALLOW_DESTRUCTIVE_TESTING=true), tests must explicitly permit
    //    mocked client initialization via setMockAllowedForTesting(true) or options.allowMock: true.
    // This blocks unapproved or real clients by default on guarded databases, preventing accidental live sessions.
    const isMockedClient = Client && (Client.name === 'FakeClient' || typeof require('whatsapp-web.js').__reset === 'function');

    if (process.env.NODE_ENV === 'test') {
        if (!isMockedClient) {
            console.warn(`🚨 [user ${userId}] Blocked attempt to initialize real WhatsApp client in test environment.`);
            return { accepted: false, reason: 'Real WhatsApp client cannot be initialized in test mode.' };
        }

        if (process.env.ALLOW_DESTRUCTIVE_TESTING === 'true') {
            const isPermitted = Boolean(global.__ALLOW_MOCKED_WHATSAPP_IN_TESTS) || Boolean(options && options.allowMock);
            if (!isPermitted) {
                try {
                    require('../utils/test-db-guard').validateTestDatabaseTarget({ requireDestructiveOptIn: true });
                    console.warn(`⚠️ [user ${userId}] WhatsApp client initialization disabled for guarded test database.`);
                    return { accepted: false, reason: 'WhatsApp client initialization is disabled for guarded tests.' };
                } catch (_) {
                    // Not a guarded database
                }
            }
        }
    }

    const s = getSession(userId);
    let manualCooldownMessage = null;
    s.destroyed = false;
    s.userDisconnected = false;

    if (s.isInitializing || s.isQueuedForInit || initQueue.some(item => item.userId === userId)) {
        if (!s.currentQR && s.startedAt && Date.now() - s.startedAt > 90000) {
            console.warn(`⚠️ [user ${userId}] WhatsApp initialization stalled for >90s — resetting and re-initializing.`);
            s.isInitializing = false;
            await safeDestroyClient(s);
        } else {
            if (s.currentQR) {
                broadcastSSE(userId, { type: 'qr', data: s.currentQR });
            }
            return { accepted: true, alreadyStarting: true };
        }
    }
    if (s.currentQR && s.client) {
        broadcastSSE(userId, { type: 'qr', data: s.currentQR });
        return { accepted: true, alreadyStarting: true, qr: s.currentQR };
    }
    if (s.isConnected && s.client) {
        return { accepted: true, alreadyConnected: true };
    }

    // Atomically claim initializing state before any async await to prevent double-connect race
    s.isInitializing = true;
    s.startedAt = Date.now();
    const gen = ++s.gen;

    const reliabilityLoaded = await hydrateReliabilityState(userId, s);
    if (gen !== s.gen || s.destroyed || s.userDisconnected) {
        return { accepted: false, reason: 'WhatsApp initialization was cancelled.' };
    }
    if (!reliabilityLoaded) {
        s.isInitializing = false;
        return { accepted: false, code: 'WA_RELIABILITY_STATE_UNAVAILABLE', reason: s.lastError };
    }

    // A dashboard click is explicit user intent, but it never bypasses an
    // active upstream cooldown.
    if (options.manualConnect) {
        const now = Date.now();
        if (hasActiveUpstreamRateLimit(s, now)) {
            s.isInitializing = false;
            const retryAfterMs = Math.max(0, s.upstreamRateLimitedUntil - now);
            scheduleCooldownRecovery(userId, s.upstreamRateLimitedUntil);
            return {
                accepted: false,
                code: 'WA_RATE_LIMITED',
                reason: 'WhatsApp is temporarily rate limiting this server. Try again after the cooldown.',
                rateLimitedUntil: s.upstreamRateLimitedUntil,
                retryAfterMs
            };
        } else {
            s.upstreamRateLimitedAt = null;
            s.upstreamRetryAfterMs = 0;
            s.upstreamRateLimitedUntil = 0;
            s.manualRateLimitAttemptAt = null;
            const saved = await persistReliabilityState(userId, s, 'manual_connect_clear_expired_cooldown');
            if (!saved) {
                s.isInitializing = false;
                return { accepted: false, code: 'WA_RELIABILITY_STATE_UNAVAILABLE', reason: s.lastError };
            }
        }
        if (s.restartTimer) { clearTimeout(s.restartTimer); s.restartTimer = null; }
        s.crashCount = 0;
        const saved = await persistReliabilityState(userId, s, 'manual_connect_reset');
        if (!saved) {
            s.isInitializing = false;
            return { accepted: false, code: 'WA_RELIABILITY_STATE_UNAVAILABLE', reason: s.lastError };
        }
    } else if (hasActiveUpstreamRateLimit(s)) {
        s.isInitializing = false;
        s.lastError = 'WhatsApp is temporarily rate limiting this server. A retry is scheduled after the cooldown.';
        console.warn(`ℹ️ [user ${userId}] Skipping WhatsApp initialization until ${new Date(s.upstreamRateLimitedUntil).toISOString()} due to upstream rate limiting.`);
        broadcastSSE(userId, { type: 'rate_limited', data: s.lastError, until: s.upstreamRateLimitedUntil });
        scheduleCooldownRecovery(userId, s.upstreamRateLimitedUntil);
        return { accepted: false, reason: s.lastError, rateLimitedUntil: s.upstreamRateLimitedUntil };
    } else if (s.crashCount > MAX_CRASHES_BEFORE_GIVING_UP) {
        s.isInitializing = false;
        s.lastError = `Stopped reconnecting after ${MAX_CRASHES_BEFORE_GIVING_UP} consecutive failures. Reconnect manually from the dashboard.`;
        return { accepted: false, reason: s.lastError };
    }

    try {
        const { getUserById } = require('./database');
        const user = await getUserById(userId);
        if (!user || user.status !== 'active' || (user.role !== 'admin' && !user.wa_enabled)) {
            s.isInitializing = false;
            console.warn(`⚠️ [user ${userId}] Denying WhatsApp client start — wa_enabled is 0 or account is not active.`);
            return { accepted: false, reason: 'WhatsApp access is not enabled for this account.' };
        }
    } catch (e) {
        // Non-fatal if DB not loaded (test harness)
    }

    if (gen !== s.gen || s.destroyed || s.userDisconnected) {
        return { accepted: false, reason: 'WhatsApp initialization was cancelled.' };
    }

    if (!s.client && countActiveSessions() >= MAX_CONCURRENT_SESSIONS) {
        s.isInitializing = false;
        const reason = 'The server is at capacity for concurrent WhatsApp connections right now. Please try again shortly.';
        console.warn(`⚠️ [user ${userId}] Refusing to start WhatsApp client — at the concurrent-session limit (${MAX_CONCURRENT_SESSIONS}).`);
        broadcastSSE(userId, { type: 'error', data: reason });
        return { accepted: false, reason };
    }

    s.lastError = null;
    const tracker = getLinkingTracker(userId);
    tracker.reset();
    tracker.log('INIT_REQUESTED');
    tracker.logLibraryFacts({
        wwebjsVersion,
        puppeteerVersion,
        webVersionCache: 'local/' + (process.env.WA_WEB_VERSION || '2.3000.1055837054-alpha')
    });

    clearTimers(s);
    try {
        await setSetting(userId, 'wa_user_disconnected', 'false');
    } catch (err) {
        s.isInitializing = false;
        s.lastError = 'WhatsApp connection state could not be saved. Initialization was deferred.';
        console.error(JSON.stringify({ event: 'WA_DISCONNECT_STATE_WRITE_FAILED', userId, message: String(err?.message || err).slice(0, 300) }));
        broadcastSSE(userId, { type: 'error', data: s.lastError });
        return { accepted: false, code: 'WA_RELIABILITY_STATE_UNAVAILABLE', reason: s.lastError };
    }

    if (s.initWatchdog) { clearTimeout(s.initWatchdog); tracker.logTimer('initWatchdog', 'cleared'); }
    tracker.logTimer('initWatchdog', 'armed', '95s');
    s.initWatchdog = setTimeout(async () => {
        if (gen !== s.gen) return;
        s.initWatchdog = null;
        tracker.logTimer('initWatchdog', 'fired');
        if (!s.isConnected && !s.currentQR && !s.userDisconnected) {
            console.warn(`🐕 [user ${userId}] Init watchdog: client did not reach ready/QR in 95s — restarting session.`);
            s.isInitializing = false;
            s.lastError = 'WhatsApp initialization timed out; reconnecting automatically.';
            await safeDestroyClient(s);
            broadcastSSE(userId, { type: 'error', data: s.lastError });
            await scheduleRestart(userId, 5000);
        }
    }, 95000);
    s.initWatchdog.unref?.();

    console.log(`🔧 [user ${userId}] Starting WhatsApp Web client...`);
    broadcastSSE(userId, { type: 'loading' });

    if (s.client) {
        await safeDestroyClient(s);
    }

    clearStaleLocks(userId);

    try {
        const onNav = (navUrl, frame) => {
            if (gen === s.gen) handlePageNavigation(userId, s, navUrl, frame);
        };
        const onResponse = (details) => {
            if (gen === s.gen && details.status === 429 && isWhatsAppHost(details.host)) {
                recordUpstreamRateLimit(s, details);
            }
        };
        s.client = new Client({
            authStrategy: new InstrumentedLocalAuth({ dataPath: authDataPath(userId) }, tracker, onNav, onResponse),
            restartOnAuthFail: true,
            takeoverOnConflict: true,
            takeoverTimeoutMs: 0,
            authTimeoutMs: 60000,
            deviceName: process.env.WA_DEVICE_NAME || 'RealityConnect',
            browserName: process.env.WA_BROWSER_NAME || 'Chrome',
            // Keep Chromium's genuine platform identity; whatsapp-web.js skips
            // both its default UA argument and page-level override for false.
            userAgent: false,
            // Temporary workaround for wwebjs/whatsapp-web.js issue #201988: WhatsApp Web
            // builds since ~1055852612 redirect unauthenticated sessions to /login/ where
            // WAWebSocketModel is null, so the qr event never fires. We pin to build
            // 2.3000.1055837054-alpha which is confirmed to stay on / with module non-null.
            // The HTML is cached locally so we never silently fall back to the live build.
            // Old builds eventually expire; remove this pin when upstream ships a fix.
            webVersion: WA_WEB_VERSION,
            webVersionCache: {
                type: 'local',
                path: WA_CACHE_DIR,
                strict: true
            },
            puppeteer: {
                headless: 'new',
                protocolTimeout: 300000,
                ...(process.env.PUPPETEER_EXECUTABLE_PATH
                    ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH }
                    : (fs.existsSync('/usr/bin/chromium')
                        ? { executablePath: '/usr/bin/chromium' }
                        : (fs.existsSync('/usr/bin/chromium-browser') ? { executablePath: '/usr/bin/chromium-browser' } : {}))),
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-accelerated-2d-canvas',
                    '--no-first-run',
                    '--disable-gpu',
                    '--disable-extensions',
                    // ── Memory-saving flags for low-RAM servers ──────────────
                    // Limit V8 heap to 512MB per renderer to avoid OOM tab reloads on active chats
                    '--js-flags=--max-old-space-size=512',
                    // Disable features that use background RAM even when idle
                    '--disable-background-timer-throttling',
                    '--disable-backgrounding-occluded-windows',
                    '--disable-breakpad',
                    '--disable-component-extensions-with-background-pages',
                    '--disable-ipc-flooding-protection',
                    // Reduce number of renderer processes
                    '--renderer-process-limit=2',
                    // Don't run Chrome's internal crash reporter — saves ~30MB
                    '--disable-crash-reporter',
                    '--noerrdialogs'
                ]
            }
        });
    } catch (err) {
        if (gen !== s.gen) return { accepted: false, reason: 'A newer WhatsApp initialization replaced this request.' };
        const msg = err && err.message ? err.message : String(err);
        console.error(`❌ [user ${userId}] Failed to create WhatsApp client:`, msg);
        s.isInitializing = false;
        s.lastError = `Failed to create client: ${msg.split('\n')[0]}`;
        await scheduleRestart(userId, 10000, hasActiveUpstreamRateLimit(s) ? 'upstream_rate_limited' : 'generic');
        return { accepted: true, starting: false };
    }

    const client = s.client;
    attachHandlers(userId, s, client, gen);

    console.log(`⏳ [user ${userId}] Added to WhatsApp initialization queue...`);
    tracker.log('QUEUE_WAIT', `queue_length=${initQueue.length + 1}`);
    s.isQueuedForInit = true;
    initQueue.push({ userId, client, gen });
    processInitQueue();

    return { accepted: true, starting: true, message: manualCooldownMessage };
}

/**
 * Maps a whatsapp-web.js message type string to a concise category name
 * stored as message_type in the messages table.
 * Only called for messages where msg.hasMedia is true.
 */
function resolveMediaType(msgType) {
    switch (String(msgType || '').toLowerCase()) {
        case 'image': return 'image';
        case 'video': return 'video';
        case 'audio':
        case 'ptt': return 'audio';   // ptt = push-to-talk (voice note)
        case 'document': return 'document';
        case 'sticker': return 'sticker';
        default: return 'media';
    }
}

const recentInboundMsgIds = new Map();
function resolveInboundMessageId(userId, msg) {
    const directId = msg?.id?._serialized || msg?.id?.id || msg?._data?.id?._serialized || msg?._data?.id?.id;
    if (directId) return String(directId);
    const crypto = require('crypto');
    const tsBucket = Math.floor((Number(msg?.timestamp) || Math.floor(Date.now() / 1000)) / 30);
    const seed = `${userId}|${msg?.from || ''}|${msg?.type || ''}|${tsBucket}|${String(msg?.body || '').slice(0, 200)}`;
    return `fb_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16)}`;
}
function isDuplicateInboundMsg(msgId, userId = null) {
    if (!msgId) return false;
    const key = userId ? `${userId}:${msgId}` : String(msgId);
    const now = Date.now();
    if (recentInboundMsgIds.size > 2000) {
        for (const [id, ts] of recentInboundMsgIds) {
            if (now - ts > 300000) recentInboundMsgIds.delete(id);
        }
    }
    if (recentInboundMsgIds.has(key)) return true;
    recentInboundMsgIds.set(key, now);
    return false;
}

function maskPhone(phone) {
    const s = String(phone || '');
    if (s.length <= 8) return '***';
    return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

function attachHandlers(userId, s, client, gen) {
    const tracker = getLinkingTracker(userId);
    const isCurrent = () => s.gen === gen && s.client === client;

    // ── QR ──────────────────────────────────────────────────
    client.on('qr', async (qr) => {
        if (!isCurrent()) return;
        console.log(`📱 [user ${userId}] QR Code ready — open Settings → WhatsApp QR to scan.`);
        tracker.onQR(qr);
        s.isConnected = false;
        if (s.initWatchdog) { clearTimeout(s.initWatchdog); s.initWatchdog = null; tracker.logTimer('initWatchdog', 'cleared'); }

        // Auto-teardown idle QR code after 3 minutes if unscanned to free RAM & CPU
        if (!s.qrTimeout) {
            tracker.logTimer('qrTimeout', 'armed', '180s');
            s.qrTimeout = setTimeout(async () => {
                if (!isCurrent()) return;
                s.qrTimeout = null;
                tracker.logTimer('qrTimeout', 'fired');
                if (!s.isConnected && s.client) {
                    console.log(`⏱️ [user ${userId}] QR code scan timed out after 3 minutes — stopping idle Chrome.`);
                    clearTimers(s);
                    s.currentQR = null;
                    s.userDisconnected = true;
                    s.connectionState = 'DISCONNECTED';
                    await safeDestroyClient(s);
                    // Mark disconnected and clean up unlinked auth profile so unscanned QR sessions
                    // do not auto-launch Chrome on every future server restart.
                    try {
                        await setSetting(userId, 'wa_user_disconnected', 'true');
                    } catch (_) { }
                    const authDir = authDataPath(userId);
                    try {
                        if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
                    } catch (_) { }
                    broadcastSSE(userId, { type: 'error', data: 'QR code timed out. Click Connect when ready to scan.' });
                }
            }, 180000);
            s.qrTimeout.unref?.();
        }

        try {
            const qrDataUrl = await qrcode.toDataURL(qr);
            if (!isCurrent() || s.destroyed || s.userDisconnected) return;
            s.currentQR = qrDataUrl;
            s.isInitializing = false;
            s.connectionState = 'QR_REQUIRED';
            // Tenant-scoped: only this account's listeners receive it.
            broadcastSSE(userId, { type: 'qr', data: s.currentQR });
        } catch (err) {
            s.isInitializing = false;
            console.error(`[user ${userId}] Failed to generate QR data URL:`, err.message);
        }
    });

    // Progress-aware sync monitor: distinguishes slow hydration from genuine deadlocks.
    // Never kills Chrome simply because 45s elapsed after 99% while Socket is healthy.
    function armSyncMonitor(triggerLabel) {
        if (s.syncWatchdog) {
            clearTimeout(s.syncWatchdog);
            s.syncWatchdog = null;
        }
        if (s.isConnected || s.userDisconnected || s.destroyed || !isCurrent()) return;
        const now = Date.now();
        if (!s.syncStartedAt) s.syncStartedAt = now;
        if (!s.lastSyncProgressAt) s.lastSyncProgressAt = now;

        const CHECK_INTERVAL_MS = 15000;
        const MAX_SYNC_STALL_MS = 120000;
        const MAX_TOTAL_SYNC_MS = 180000;
        let nudgeInjectAttempted = false;

        const scheduleNextCheck = () => {
            if (!isCurrent() || s.isConnected || s.userDisconnected || s.destroyed) return;
            s.syncWatchdog = setTimeout(async () => {
                if (!isCurrent()) return;
                s.syncWatchdog = null;
                if (s.isConnected || s.currentQR || s.userDisconnected || s.destroyed) return;

                const page = client.pupPage;
                if (!page || page.isClosed()) {
                    tracker.logTimer('syncWatchdog', 'fired', 'page_closed');
                    s.isInitializing = false;
                    s.lastError = 'WhatsApp browser page closed during sync; reconnecting automatically.';
                    transitionState(userId, s, LIFECYCLE_STATES.DEGRADED, 'sync_page_closed');
                    logBrowserRestart({
                        userId, gen, initiatedBy: 'syncMonitor', fn: 'scheduleRestart',
                        reason: 'page_closed_during_sync', browserHealthy: false,
                        nonDestructiveAttempted: false, authPreserved: true
                    });
                    await safeDestroyClient(s);
                    broadcastSSE(userId, { type: 'reconnecting', error: s.lastError });
                    await scheduleRestart(userId, 3000, 'nav_reload');
                    return;
                }

                // Level 2 check: if Socket is already CONNECTED but WWebJS isn't injected (99% stall),
                // nudge injection directly instead of destroying Chrome.
                try {
                    const health = await inspectPageHealth(page);
                    if (health.socketConnected && !health.hasWWebJS && !nudgeInjectAttempted) {
                        nudgeInjectAttempted = true;
                        tracker.log('SYNC_STALL_NUDGE_INJECT', `trigger=${triggerLabel}`);
                        try {
                            if (typeof client._runSafeInject === 'function') {
                                await client._runSafeInject(2);
                            } else if (typeof client.inject === 'function') {
                                await client.inject();
                            }
                        } catch (_) { }
                        if (s.isConnected) return;
                    }
                } catch (_) { }

                const elapsedTotal = Date.now() - (s.syncStartedAt || Date.now());
                const elapsedStall = Date.now() - (s.lastSyncProgressAt || Date.now());
                if (elapsedStall >= MAX_SYNC_STALL_MS || elapsedTotal >= MAX_TOTAL_SYNC_MS) {
                    tracker.logTimer('syncWatchdog', 'fired', `stallMs=${elapsedStall} totalMs=${elapsedTotal}`);
                    console.warn(`🐕 [user ${userId}] Sync monitor: stalled for ${Math.round(elapsedStall / 1000)}s (total ${Math.round(elapsedTotal / 1000)}s) — restarting session.`);
                    s.isInitializing = false;
                    s.lastError = 'WhatsApp sync stalled; reconnecting automatically.';
                    transitionState(userId, s, LIFECYCLE_STATES.DEGRADED, 'sync_stalled_timeout');
                    logBrowserRestart({
                        userId, gen, initiatedBy: 'syncMonitor', fn: 'scheduleRestart',
                        reason: `sync_stalled_${Math.round(elapsedStall / 1000)}s`, browserHealthy: true,
                        nonDestructiveAttempted: nudgeInjectAttempted, authPreserved: true
                    });
                    await safeDestroyClient(s);
                    broadcastSSE(userId, { type: 'reconnecting', error: s.lastError });
                    await scheduleRestart(userId, 5000, 'nav_reload');
                    return;
                }

                scheduleNextCheck();
            }, CHECK_INTERVAL_MS);
            s.syncWatchdog.unref?.();
        };

        tracker.logTimer('syncWatchdog', 'armed', `progress-aware (${triggerLabel})`);
        scheduleNextCheck();
    }

    // ── Loading Screen & State Tracking ─────────────────────
    client.on('loading_screen', (percent, message) => {
        if (!isCurrent()) return;
        console.log(`⏳ [user ${userId}] WhatsApp Loading: ${percent}% — ${message || 'syncing'}`);
        tracker.log('LOADING_SCREEN', `percent=${percent}% message="${message || 'syncing'}"`);
        if (s.qrTimeout) {
            clearTimeout(s.qrTimeout);
            s.qrTimeout = null;
            tracker.logTimer('qrTimeout', 'cleared', 'loading_screen sync started');
        }
        if (s.initWatchdog) {
            clearTimeout(s.initWatchdog);
            s.initWatchdog = null;
            tracker.logTimer('initWatchdog', 'cleared', 'loading_screen sync started');
        }
        if (!s.isConnected && !s.userDisconnected && !s.destroyed) {
            const pctNum = Number(percent);
            if (!Number.isNaN(pctNum) && s.lastSyncProgressPercent !== pctNum) {
                s.lastSyncProgressPercent = pctNum;
                s.lastSyncProgressAt = Date.now();
            }
            transitionState(userId, s, pctNum > 0 ? LIFECYCLE_STATES.SYNCING : LIFECYCLE_STATES.AUTHENTICATING, 'loading_screen');
            if (!s.syncWatchdog) {
                armSyncMonitor('loading_screen');
            }
        }
        broadcastSSE(userId, { type: 'loading_screen', percent, message: message || 'syncing' });
    });

    client.on('change_state', (state) => {
        if (!isCurrent()) return;
        console.log(`🔄 [user ${userId}] WhatsApp State: ${state}`);
        tracker.log('CHANGE_STATE', `state=${state}`);
        if (state === 'UNPAIRED' || state === 'UNPAIRED_IDLE') {
            s.isConnected = false;
            s.connectionState = 'LOGGED_OUT';
            s.lastDisconnectedAt = Date.now();
            s.lastDisconnectReason = state;
        } else if (state === 'CONNECTED') {
            s.nonConnectedCount = 0;
            s.staleConnectedSince = null;
            s.transientKeepAliveFailures = 0;
            if (s.restartTimer && !s.destroyed && !s.userDisconnected) {
                clearTimeout(s.restartTimer);
                s.restartTimer = null;
                tracker.logTimer('restartTimer', 'cleared', 'state recovered to CONNECTED');
                s.isConnected = true;
                s.connectionState = 'CONNECTED';
                s.lastConnectedAt = s.lastConnectedAt || Date.now();
                s.lastDisconnectReason = null;
                s.crashCount = 0;
                s.lastError = null;
                broadcastSSE(userId, { type: 'ready', phone: client.info?.wid?.user || 'unknown' });
                return;
            }
        }
        broadcastSSE(userId, { type: 'change_state', state });
    });

    // ── Auth ────────────────────────────────────────────────
    client.on('authenticated', () => {
        if (!isCurrent()) return;
        console.log(`✅ [user ${userId}] WhatsApp Authenticated!`);
        tracker.log('AUTHENTICATED');
        s.currentQR = null;
        s.isInitializing = false;
        s.lastSyncProgressAt = Date.now();
        transitionState(userId, s, LIFECYCLE_STATES.AUTHENTICATED, 'authenticated');
        if (s.qrTimeout) { clearTimeout(s.qrTimeout); s.qrTimeout = null; tracker.logTimer('qrTimeout', 'cleared'); }
        if (s.initWatchdog) { clearTimeout(s.initWatchdog); s.initWatchdog = null; tracker.logTimer('initWatchdog', 'cleared'); }
        if (!s.isConnected && !s.userDisconnected && !s.syncWatchdog) {
            armSyncMonitor('post_auth');
        }
        broadcastSSE(userId, { type: 'authenticated' });
    });

    // ── Ready ───────────────────────────────────────
    client.on('ready', async () => {
        if (!isCurrent()) return;
        if (s.isConnected) return;
        console.log(`✅ [user ${userId}] WhatsApp Client is READY!`);
        tracker.onReady(client.info?.wid?.user || 'unknown');
        s.isConnected = true;
        s.isRecoveringNavigation = false;
        s.syncStartedAt = null;
        s.lastSyncProgressPercent = null;
        s.lastSyncProgressAt = null;
        transitionState(userId, s, LIFECYCLE_STATES.READY, 'ready');
        s.lastConnectedAt = Date.now();
        s.lastDisconnectReason = null;
        s.isInitializing = false;
        s.isHibernated = false;
        s.currentQR = null;
        s.crashCount = 0;
        s.upstreamRateLimitedAt = null;
        s.upstreamRetryAfterMs = 0;
        s.upstreamRateLimitedUntil = 0;
        s.lastError = null;
        s.lastActivityAt = Date.now();
        s.transientKeepAliveFailures = 0;
        s.nonConnectedCount = 0;
        s.readyPersistencePromise = persistReliabilityState(userId, s, 'ready');
        const reliabilitySaved = await s.readyPersistencePromise;
        if (!reliabilitySaved) {
            broadcastSSE(userId, { type: 'error', data: s.lastError });
        }
        if (s.initWatchdog) { clearTimeout(s.initWatchdog); s.initWatchdog = null; tracker.logTimer('initWatchdog', 'cleared'); }
        if (s.syncWatchdog) { clearTimeout(s.syncWatchdog); s.syncWatchdog = null; tracker.logTimer('syncWatchdog', 'cleared'); }
        if (s.qrTimeout) { clearTimeout(s.qrTimeout); s.qrTimeout = null; tracker.logTimer('qrTimeout', 'cleared'); }

        try {
            if (client.pupBrowser?.process()?.pid) {
                s.browserPid = client.pupBrowser.process().pid;
            }
        } catch (_) { }

        try {
            if (client.pupPage && !client.pupPage.isClosed()) {
                const docFacts = await client.pupPage.evaluate(() => {
                    if (!window.__rcDocToken) {
                        window.__rcDocToken = 'rc_' + Date.now() + '_' + Math.random().toString(36).slice(2);
                    }
                    return {
                        token: window.__rcDocToken,
                        timeOrigin: window.performance?.timeOrigin || 0
                    };
                });
                s.docToken = docFacts.token;
                s.docTimeOrigin = docFacts.timeOrigin;
            }
        } catch (_) { }

        try {
            broadcastSSE(userId, { type: 'ready', phone: client.info?.wid?.user || 'unknown' });
        } catch (e) { }

        clearTimers(s);

        tracker.logTimer('keepAlive', 'armed', '15s');
        s.staleConnectedSince = null;
        s.keepAliveTimer = setInterval(async () => {
            if (!isCurrent()) return;
            if (s.isCheckingKeepAlive) return;
            s.isCheckingKeepAlive = true;

            let timeoutHandle = null;
            try {
                const state = await Promise.race([
                    client.getState(),
                    new Promise((_, rej) => {
                        timeoutHandle = setTimeout(() => rej(new Error('getState timeout')), 10000);
                    })
                ]);
                if (!isCurrent()) return;

                if (state && state !== 'CONNECTED') {
                    if (!s.staleConnectedSince) s.staleConnectedSince = Date.now();
                    s.nonConnectedCount = (s.nonConnectedCount || 0) + 1;
                    if (s.nonConnectedCount >= 3 || (Date.now() - s.staleConnectedSince >= 45000)) {
                        console.warn(`⚠️ [user ${userId}] WhatsApp state has been ${state} for >=45s — scheduling reconnect.`);
                        s.nonConnectedCount = 0;
                        s.staleConnectedSince = null;
                        s.isConnected = false;
                        s.connectionState = 'RECONNECTING';
                        s.lastDisconnectedAt = Date.now();
                        s.lastDisconnectReason = `state_${state}`;
                        await scheduleRestart(userId, 5000);
                    }
                } else if (state === 'CONNECTED') {
                    s.nonConnectedCount = 0;
                    s.staleConnectedSince = null;
                    s.transientKeepAliveFailures = 0;
                }
            } catch (e) {
                if (!isCurrent()) return;
                const msg = e.message || '';
                if (!s.staleConnectedSince) s.staleConnectedSince = Date.now();
                s.transientKeepAliveFailures = (s.transientKeepAliveFailures || 0) + 1;
                if (s.transientKeepAliveFailures >= 3 || (Date.now() - s.staleConnectedSince >= 45000)) {
                    s.transientKeepAliveFailures = 0;
                    s.staleConnectedSince = null;
                    s.isConnected = false;
                    s.connectionState = 'RECONNECTING';
                    s.lastDisconnectedAt = Date.now();
                    s.lastDisconnectReason = `keepalive_${msg.split('\n')[0]}`;
                    console.warn(`⚠️ [user ${userId}] Keep-alive failed >=45s (${msg.split('\n')[0]}) — reconnecting.`);
                    await scheduleRestart(userId, 5000);
                }
            } finally {
                if (timeoutHandle) clearTimeout(timeoutHandle);
                s.isCheckingKeepAlive = false;
            }
        }, 15000);
        s.keepAliveTimer.unref?.();

        tracker.logTimer('watchdog', 'armed', '90s');
        s.watchdogTimer = setInterval(() => {
            if (!isCurrent()) return;
            if (s.currentQR || s.isInitializing || s.restartTimer || s.destroyed || s.userDisconnected) {
                return;
            }
            if (!s.isConnected) {
                console.warn(`🐕 [user ${userId}] Watchdog: not connected and not restarting — triggering restart.`);
                tracker.logTimer('watchdog', 'fired');
                scheduleRestart(userId, 5000).catch(err => console.error(JSON.stringify({ event: 'WA_WATCHDOG_RESTART_FAILED', userId, message: String(err?.message || err).slice(0, 300) })));
            }
        }, 90000);
        s.watchdogTimer.unref?.();
    });

    // ── Auth failure ─────────────────────────────────────────
    client.on('auth_failure', async msg => {
        if (!isCurrent()) return;
        console.error(`❌ [user ${userId}] WhatsApp Auth failure:`, msg);
        tracker.log('AUTH_FAILURE', `msg="${msg}"`);
        s.isConnected = false;
        s.isInitializing = false;
        s.currentQR = null;
        s.connectionState = 'AUTH_FAILURE';
        s.lastDisconnectedAt = Date.now();
        s.lastDisconnectReason = String(msg || 'auth_failure');
        s.lastError = 'WhatsApp authentication failed. You may need to scan the QR code again.';
        clearTimers(s);
        // Stale auth credentials on disk rejected by WhatsApp — wipe auth so next attempt gets a clean QR
        const authDir = authDataPath(userId);
        try {
            if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
        } catch (_) { }
        await safeDestroyClient(s);
        broadcastSSE(userId, { type: 'error', data: s.lastError });
    });

    // ── Disconnected ─────────────────────────────────────────
    client.on('disconnected', async (reason) => {
        if (!isCurrent()) return;
        console.log(`❌ [user ${userId}] WhatsApp disconnected:`, reason);
        tracker.log('DISCONNECTED', `reason="${reason}"`);
        s.isConnected = false;
        s.isInitializing = false;
        s.currentQR = null;
        s.lastDisconnectedAt = Date.now();
        s.lastDisconnectReason = String(reason || 'transient');
        clearTimers(s);

        if (s.userDisconnected || s.destroyed) {
            s.connectionState = 'DISCONNECTED';
            console.log(`ℹ️ [user ${userId}] Client disconnected following manual action — no auto-reconnect.`);
            return;
        }

        if (reason === 'LOGOUT') {
            s.userDisconnected = true;
            s.connectionState = 'LOGGED_OUT';
            s.lastError = 'WhatsApp was logged out from the phone.';
            const authDir = authDataPath(userId);
            try {
                if (fs.existsSync(authDir)) fs.rmSync(authDir, { recursive: true, force: true });
            } catch (_) { }
            await safeDestroyClient(s);
            broadcastSSE(userId, { type: 'logged_out', reason: 'LOGOUT', error: s.lastError });
        } else {
            // Ordinary/transient disconnect (network drop, conflict, browser crash, navigation)
            // NEVER wipe auth!
            s.lastError = `Disconnected (${reason || 'transient'})`;
            broadcastSSE(userId, { type: 'reconnecting', reason, error: s.lastError });
            s.restartSchedulingPromise = scheduleRestart(userId, 8000);
            await s.restartSchedulingPromise;
        }
    });

    // ── Client error (Puppeteer level) ───────────────────────
    client.on('error', (err) => {
        if (!isCurrent()) return;
        const msg = err?.message || String(err);
        const ignorable = ['Target closed', 'Session closed', 'Execution context', 'Protocol error'];
        if (ignorable.some(s2 => msg.includes(s2))) return;
        console.error(`❌ [user ${userId}] WhatsApp client error:`, msg.split('\n')[0]);
    });

    // ── Raw message create event (diagnostics & logging) ─────
    client.on('message_create', (msg) => {
        if (!isCurrent()) return;
        try {
            const msgId = msg?.id?._serialized || null;
            const rawFrom = String(msg?.from || '');
            const msgType = msg?.type || (msg?.hasMedia ? 'media' : 'text');
            const shape = getFromShape(rawFrom);
            tracker.onInboundEvent('message_create', {
                id: msgId,
                type: msgType,
                fromMe: !!msg?.fromMe,
                isGroup: !!(msg?.isGroupMsg || rawFrom.endsWith('@g.us')),
                isStatus: !!(msg?.isStatus || rawFrom.endsWith('@broadcast')),
                fromShape: shape,
                maskedFrom: maskPhone(rawFrom),
                stage: 'received'
            });
        } catch (_) { }
    });

    // ── Incoming message ─────────────────────────────────────
    client.on('message', async msg => {
        if (!isCurrent()) return;
        try {
            const msgId = resolveInboundMessageId(userId, msg);
            const rawFrom = String(msg.from || '');
            const msgType = msg.type || (msg.hasMedia ? 'media' : 'text');
            const shape = getFromShape(rawFrom);

            tracker.onInboundEvent('message', {
                id: msgId,
                type: msgType,
                fromMe: !!msg.fromMe,
                isGroup: !!(msg.isGroupMsg || rawFrom.endsWith('@g.us')),
                isStatus: !!(msg.isStatus || rawFrom.endsWith('@broadcast')),
                fromShape: shape,
                maskedFrom: maskPhone(rawFrom),
                stage: 'received'
            });

            if (msg.isGroupMsg || rawFrom.endsWith('@g.us')) {
                console.log(`[STAGE:DROP_GROUP] [user ${userId}] Dropping group message from ${maskPhone(rawFrom)}`);
                tracker.onInboundStage('DROP_GROUP', `from=${maskPhone(rawFrom)}`);
                return;
            }
            if (msg.isStatus || rawFrom.endsWith('@broadcast')) {
                console.log(`[STAGE:DROP_STATUS] [user ${userId}] Dropping status/broadcast message`);
                tracker.onInboundStage('DROP_STATUS');
                return;
            }
            if (msg.fromMe) {
                console.log(`[STAGE:DROP_FROM_ME] [user ${userId}] Dropping outbound/own message`);
                tracker.onInboundStage('DROP_FROM_ME');
                return;
            }

            if (msgId && isDuplicateInboundMsg(msgId, userId)) {
                console.log(`[STAGE:DROP_DUP] [user ${userId}] Dropping duplicate inbound message ${msgId}`);
                tracker.onInboundStage('DROP_DUP', `id=${msgId}`);
                return;
            }

            // Extract sender address. For modern multi-device WhatsApp, msg.from
            // may be an LID (<digits>@lid). If so, resolve the actual phone number
            // from contact metadata so subsequent sends/CRM lookup use the E.164 number.
            let phone = rawFrom.split('@')[0].replace(/\D/g, '');
            if (!/^\d{7,15}$/.test(phone)) {
                console.log(`[STAGE:DROP_INVALID_PHONE] [user ${userId}] Invalid phone from ${maskPhone(rawFrom)}`);
                tracker.onInboundStage('DROP_INVALID_PHONE', `from=${maskPhone(rawFrom)}`);
                return;
            }

            // Mark the session as active so the hibernation timer is re-armed.
            s.lastActivityAt = Date.now();
            s.lastMessageReceivedAt = s.lastActivityAt;
            armHibernationTimer(userId);

            let contactName = '';
            try {
                const contact = await msg.getContact();
                contactName = String(contact?.pushname || contact?.name || '').slice(0, 200);
                if (contact?.number && /^\d{7,15}$/.test(contact.number)) {
                    phone = contact.number;
                }
            } catch (e) { /* non-fatal */ }

            // ── Incoming media (image, document, video, audio, sticker) ──────
            // msg.body is empty/null for media-only messages. The previous
            // `if (!msg.body) return` silently dropped them — no DB record,
            // no awareness that a lead sent a floor plan or payment screenshot.
            //
            // Now we save a record for every inbound message, including media.
            // We do NOT download the file (no disk I/O, no memory spike) and
            // do NOT trigger an AI reply — the chatbot receives text only.
            // An optional acknowledgement to the sender is controlled via the
            // 'media_ack_reply' setting (default: empty = no reply).
            if (msg.hasMedia || !msg.body || msg.body.trim() === '') {
                if (msg.hasMedia) {
                    console.log(`[STAGE:MEDIA_MSG] [user ${userId}] id=${msgId || 'none'} type=${msgType} from=${maskPhone(phone)}`);
                    tracker.onInboundStage('MEDIA_MSG', `id=${msgId || 'none'} type=${msgType} from=${maskPhone(phone)}`);
                    // Derive a safe description from message metadata only.
                    // Never download the file here — that would block the
                    // event loop for large files and is unnecessary for logging.
                    const mimeType = String(msg.mimetype || msg.type || 'unknown').slice(0, 100);
                    const fileName = String(msg.filename || '').slice(0, 200);
                    const caption = String(msg.body || msg.caption || '').slice(0, 500);
                    const mediaType = resolveMediaType(msg.type);
                    const bodyText = caption ||
                        (fileName ? `[${mediaType}: ${fileName}]` : `[${mediaType}]`);

                    try {
                        await logMessage(userId, {
                            waMessageId: msg.id?._serialized || null,
                            phone,
                            contactName,
                            direction: 'incoming',
                            messageType: mediaType,
                            body: bodyText,
                            status: 'received'
                        });
                    } catch (dbErr) {
                        console.error(`   ⚠️ [user ${userId}] Failed to log incoming media:`, dbErr.message);
                    }

                    // Optional single acknowledgement reply, default off.
                    // Configurable per-tenant via Settings → chatbot_media_ack_reply.
                    // Empty string (default) means no reply is sent.
                    try {
                        const ackReply = await getSetting(userId, 'chatbot_media_ack_reply');
                        if (ackReply && ackReply.trim()) {
                            await msg.reply(ackReply.trim().slice(0, 500));
                            await logMessage(userId, {
                                phone, contactName, direction: 'outgoing',
                                messageType: 'text', body: ackReply.trim().slice(0, 500),
                                status: 'sent'
                            });
                        }
                    } catch (ackErr) {
                        console.warn(`   ⚠️ [user ${userId}] Media ack reply failed (non-fatal):`, ackErr.message?.split('\n')[0]);
                    }

                    // Schedule lead analysis so media messages appear in the pipeline
                    try {
                        const { scheduleAutoAnalysis } = require('./lead-analyzer');
                        scheduleAutoAnalysis(userId, phone);
                    } catch (_) { }
                }
                // Pure empty-body non-media messages (e.g. location, contact
                // cards) are silently skipped — no meaningful body to store.
                return;
            }

            console.log(`[STAGE:TEXT_INBOUND] [user ${userId}] id=${msgId || 'none'} from=${maskPhone(phone)} chars=${msg.body.length}`);
            tracker.onInboundStage('TEXT_INBOUND', `id=${msgId || 'none'} from=${maskPhone(phone)} chars=${msg.body.length}`);
            console.log(`[STAGE:CALL_CHATBOT] [user ${userId}] id=${msgId || 'none'} phone=${maskPhone(phone)}`);
            tracker.onInboundStage('CALL_CHATBOT', `id=${msgId || 'none'} phone=${maskPhone(phone)}`);
            await Promise.race([
                processMessage(userId, phone, msg.body, contactName, client, msg),
                new Promise((_, rej) => setTimeout(() => rej(new Error('processMessage timeout after 90s')), 90000))
            ]);
            console.log(`[STAGE:CHATBOT_RESOLVED] [user ${userId}] id=${msgId || 'none'}`);
            tracker.onInboundStage('CHATBOT_RESOLVED', `id=${msgId || 'none'}`);
        } catch (error) {
            // Swallowed on purpose, and only here: an inbound message handler
            // rejecting would be an unhandledRejection, which server.js
            // treats as fatal — one malformed message would restart the
            // process and disconnect every other tenant.
            console.error(`❌ [STAGE:HANDLER_ERROR] [user ${userId}] message handler error (non-fatal):`, error.message?.split('\n')[0]);
            tracker.onInboundStage('HANDLER_ERROR', error.message?.split('\n')[0]);
        }
    });

    // ── Delivery acks ────────────────────────────────────────
    // Source: node_modules/whatsapp-web.js/src/util/Constants.js
    //   MessageAck: -1=ERROR, 0=PENDING, 1=ACK_SERVER(sent),
    //               2=ACK_DEVICE(delivered), 3=ACK_READ, 4=ACK_PLAYED(=read)
    //
    // We never downgrade: once a message is 'read' it stays 'read'
    // even if a later ack arrives with a lower value (e.g. out-of-order
    // delivery from an offline device). The SQL in updateMessageAckStatus
    // enforces this with a rank comparison.
    client.on('message_ack', async (msg, ack) => {
        if (!isCurrent()) return;
        try {
            const waId = msg?.id?._serialized;
            const rawTo = String(msg?.to || '');
            const rawFrom = String(msg?.from || '');
            const shape = getFromShape(rawTo || rawFrom);
            tracker.log('MESSAGE_ACK', `id=${waId || 'none'} ack=${ack} shape=${shape}`);
            if (!waId || typeof ack !== 'number') return;
            await updateMessageAckStatus(userId, waId, ack);
        } catch (ackErr) {
            // Non-fatal: ack tracking is best-effort. The message was
            // already sent; losing the status update is not data loss.
            console.warn(`   ⚠️ [user ${userId}] message_ack update failed (non-fatal):`, ackErr.message?.split('\n')[0]);
        }
    });
}

// ─── Tear down a user's session entirely (suspend / delete) ───
/**
 * Fully removes an account's live session: timers, SSE streams, Chrome
 * process, and registry entry.
 *
 * `destroyed` is set first so any in-flight event handler or pending restart
 * timer that fires during teardown does not resurrect the session — the
 * exact reason a suspended account could previously reconnect itself
 * seconds after being cut off.
 */
async function destroyClientForUser(userId, { wipeAuth = false, markUserDisconnected = true } = {}) {
    userId = Number(userId);
    const s = getSession(userId, false);
    if (!s) return;
    s.gen++;
    s.destroyed = true;
    s.userDisconnected = true;
    s.isHibernated = false;
    if (markUserDisconnected) {
        try {
            await setSetting(userId, 'wa_user_disconnected', 'true');
        } catch (err) {
            console.error(JSON.stringify({ event: 'WA_DISCONNECT_STATE_WRITE_FAILED', userId, message: String(err?.message || err).slice(0, 300) }));
        }
    }
    clearTimers(s);
    for (let i = initQueue.length - 1; i >= 0; i--) {
        if (initQueue[i].userId === userId) initQueue.splice(i, 1);
    }
    s.isQueuedForInit = false;
    s.isConnected = false;
    s.isInitializing = false;
    s.currentQR = null;
    s.connectionState = 'DISCONNECTED';
    s.lastDisconnectedAt = Date.now();
    s.lastDisconnectReason = wipeAuth ? 'explicit_logout' : (markUserDisconnected ? 'manual_disconnect' : 'shutdown');
    if (markUserDisconnected) {
        s.crashCount = 0;
        const saved = await persistReliabilityState(userId, s, 'explicit_disconnect', { allowDestroyed: true });
        if (!saved) console.error(JSON.stringify({ event: 'WA_RELIABILITY_DISCONNECT_PERSIST_FAILED', userId }));
    }
    s.lastError = null;

    broadcastSSE(userId, { type: 'disconnected' });
    if (Array.isArray(s.sseClients) && s.sseClients.length > 0) {
        const clients = [...s.sseClients];
        for (const c of clients) removeSseClient(s, c);
    }

    if (wipeAuth && s.client) {
        try {
            await Promise.race([
                s.client.logout(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('logout timeout')), 4000))
            ]);
        } catch (e) { /* client may already be closed or disconnected */ }
    }

    await safeDestroyClient(s);

    // Clean up saved auth directory ONLY on explicit wipeAuth request
    if (wipeAuth) {
        const authDir = authDataPath(userId);
        try {
            if (fs.existsSync(authDir)) {
                fs.rmSync(authDir, { recursive: true, force: true });
            }
        } catch (e) { /* non-fatal */ }
    }
}

/** Tears down every session — used by graceful shutdown. */
async function destroyAllClients() {
    const ids = [...sessions.keys()];
    // Graceful shutdown must preserve saved auth on disk!
    await Promise.all(ids.map(id => destroyClientForUser(id, {
        wipeAuth: false,
        markUserDisconnected: false
    }).catch(() => { })));
    return ids.length;
}

// ─── SSE client handler (scoped per user) ──────────────────────
/**
 * Attaches one browser tab to an account's event stream.
 *
 * Called only from a requireAuth-protected route with req.user.id, so the
 * stream is bound to the authenticated account and a client cannot ask for
 * another tenant's QR by changing a parameter — there is no parameter.
 */
function addSSEClient(userId, req, res) {
    userId = Number(userId);
    const s = getSession(userId);

    // Refuse before allocating anything. Returning 429 with a JSON body (not
    // an event stream) tells the frontend to stop reconnecting.
    if (s.sseClients.length >= MAX_SSE_CLIENTS_PER_USER) {
        return res.status(429).json({
            success: false,
            error: 'Too many open status streams for this account. Close other tabs and try again.',
            code: 'SSE_LIMIT'
        });
    }
    if (totalSseClients >= MAX_SSE_CLIENTS_TOTAL) {
        return res.status(503).json({
            success: false,
            error: 'The server is at capacity for live status streams. Please retry shortly.',
            code: 'SSE_CAPACITY'
        });
    }

    // ─── SSE Origin Validation (Critical Security Fix) ─────────────────
    // SameSite=Lax allows cross-site GET with cookies, so a malicious site
    // could open /api/qr-stream in a top-level navigation and steal the QR
    // code. Validate Origin and Sec-Fetch-Site headers to prevent this.
    const { isOriginAllowed } = require('../config/cors');
    const origin = req.headers.origin;
    if (origin && !isOriginAllowed(origin)) {
        return res.status(403).json({
            success: false,
            error: 'Invalid origin for SSE',
            code: 'ORIGIN_REJECTED'
        });
    }
    // Defense in depth: reject cross-site navigations even if Origin is missing
    if (req.headers['sec-fetch-site'] === 'cross-site') {
        return res.status(403).json({
            success: false,
            error: 'Cross-site SSE not allowed',
            code: 'CSRF_REJECTED'
        });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Connection', 'keep-alive');
    // Tells nginx/Caddy not to buffer, without which events arrive in batches
    // (or not at all) behind a reverse proxy.
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    const client = { req, res, heartbeat: null, userId };
    s.sseClients.push(client);
    totalSseClients++;

    const send = (obj) => {
        try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch (e) { removeSseClient(s, client); }
    };

    // Cancel the hibernation countdown while the user has their tab open —
    // there's no point freeing Chrome while they're actively looking at it.
    if (s.hibernationTimer) { clearTimeout(s.hibernationTimer); s.hibernationTimer = null; }

    if (s.isConnected && s.client?.info) {
        send({ type: 'ready', phone: s.client.info.wid.user });
    } else if (s.currentQR) {
        send({ type: 'qr', data: s.currentQR });
    } else if (s.userDisconnected) {
        send({ type: 'disconnected' });
    } else {
        send({ type: 'loading' });
        // Covers two cases:
        //   1. Nothing started yet (first visit after signup)
        //   2. Session was hibernated — silently revive Chrome without a new QR.
        if (!s.isInitializing && !s.client) {
            initWhatsAppClient(userId).then(result => {
                if (result && result.accepted === false) send({ type: 'error', data: result.reason });
            }).catch(e => {
                send({ type: 'error', data: e.message });
            });
        }
    }

    client.heartbeat = setInterval(() => {
        // Rate-limit heartbeats: max 180 per connection (1 hour at 20s intervals)
        // Prevents a malicious/buggy client from holding the connection forever.
        if (++client.hbSent > 180) {
            removeSseClient(s, client);
            return;
        }
        try {
            res.write(': heartbeat\n\n');
        } catch (e) {
            removeSseClient(s, client);
        }
    }, 20000);
    client.heartbeat.unref?.();
    client.hbSent = 0;

    // Both events matter: 'close' covers a normal disconnect, 'error' covers a
    // reset connection. Missing either leaks the timer and the array entry —
    // which is how an SSE endpoint becomes a memory and file-descriptor leak.
    const cleanup = () => {
        removeSseClient(s, client);
        // User closed their tab. If nobody else is watching, re-arm the
        // hibernation countdown so Chrome is freed after the idle window.
        if (s.sseClients.length === 0 && s.isConnected && !s.destroyed && !s.userDisconnected) {
            armHibernationTimer(userId);
        }
    };
    req.on('close', cleanup);
    req.on('error', cleanup);
    res.on('error', cleanup);
}

// ─── Exports ─────────────────────────────────────────────────
function getClient(userId) {
    const s = getSession(Number(userId), false);
    return s ? s.client : null;
}

/**
 * Single session provider contract returning the verified active session or throwing
 * typed SESSION_NOT_CONNECTED error (with WA_NOT_CONNECTED compatibility).
 */
function getConnectedSession(userId) {
    const uid = Number(userId);
    if (!Number.isSafeInteger(uid) || uid <= 0) {
        const err = new Error('Valid userId is required');
        err.code = 'INVALID_USER_ID';
        err.status = 400;
        throw err;
    }
    const s = getSession(uid, false);
    if (!s || !s.isConnected || !s.client) {
        const err = new Error('WhatsApp client is not connected');
        err.code = 'SESSION_NOT_CONNECTED';
        err.subCode = 'WA_NOT_CONNECTED';
        err.status = 409;
        throw err;
    }
    return s;
}

function getStatus(userId) {
    const s = getSession(Number(userId), false);
    if (!s) return {
        state: 'disconnected',
        connectionState: 'DISCONNECTED',
        connected: false,
        phone: null,
        started: false,
        initializing: false,
        hibernated: false,
        disconnected: true,
        error: null,
        reconnectAttempt: 0,
        lastConnectedAt: null,
        lastDisconnectedAt: null,
        lastDisconnectReason: null,
        lastMessageReceivedAt: null,
        lastMessageSentAt: null,
        health: { staleSince: null, memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024)) },
        qr: null,
        rateLimitedUntil: null
    };

    // Decision C6: verify stale connected state with cheap cached check (every 10s max)
    if (s.isConnected && s.client && !s.isCheckingLiveState) {
        const now = Date.now();
        if (now - (s.lastLiveStateCheck || 0) > 10000) {
            s.isCheckingLiveState = true;
            let timeoutHandle = null;
            Promise.race([
                s.client.getState(),
                new Promise((_, rej) => {
                    timeoutHandle = setTimeout(() => rej(new Error('timeout')), 5000);
                })
            ]).then(liveState => {
                s.lastLiveStateCheck = Date.now();
                if (liveState && liveState !== 'CONNECTED') {
                    if (!s.staleConnectedSince) s.staleConnectedSince = Date.now();
                } else if (liveState === 'CONNECTED') {
                    s.staleConnectedSince = null;
                }
            }).catch(() => {
                s.lastLiveStateCheck = Date.now();
                if (!s.staleConnectedSince) s.staleConnectedSince = Date.now();
            }).finally(() => {
                if (timeoutHandle) clearTimeout(timeoutHandle);
                s.isCheckingLiveState = false;
            });
        }
    }

    let isEffectivelyConnected = s.isConnected;
    if (s.isConnected && s.staleConnectedSince && (Date.now() - s.staleConnectedSince >= 35000)) {
        isEffectivelyConnected = false;
    }

    let state = 'disconnected';
    if (isEffectivelyConnected) {
        state = 'connected';
    } else if (s.currentQR) {
        state = 'qr_ready';
    } else if (s.restartTimer || s.isRecoveringNavigation) {
        state = 'reconnecting';
    } else if (s.isInitializing || s.connectionState === 'AUTHENTICATING' || s.connectionState === 'AUTHENTICATED' || s.connectionState === 'SYNCING') {
        state = 'connecting';
    } else if (s.connectionState === 'LOGGED_OUT') {
        state = 'logged_out';
    } else if (s.userDisconnected) {
        state = 'disconnected';
    } else if (s.lastError || (s.isConnected && !isEffectivelyConnected)) {
        state = 'error';
    }

    let connectionState = s.connectionState || 'DISCONNECTED';
    if (isEffectivelyConnected) connectionState = 'CONNECTED';
    else if (s.currentQR) connectionState = 'QR_REQUIRED';
    else if (s.isRecoveringNavigation) connectionState = 'RECOVERING';
    else if (s.restartTimer) connectionState = 'RECONNECTING';
    else if (s.isInitializing) connectionState = 'INITIALIZING';

    return {
        state,
        connectionState,
        connected: isEffectivelyConnected,
        phone: isEffectivelyConnected && s.client?.info ? s.client.info.wid.user : null,
        started: !!(s.client || s.isInitializing),
        initializing: !!s.isInitializing,
        hibernated: !!s.isHibernated,
        disconnected: !!s.userDisconnected,
        error: s.lastError || null,
        reconnectAttempt: s.crashCount || 0,
        lastConnectedAt: s.lastConnectedAt || null,
        lastDisconnectedAt: s.lastDisconnectedAt || null,
        lastDisconnectReason: s.lastDisconnectReason || null,
        lastMessageReceivedAt: s.lastMessageReceivedAt || null,
        lastMessageSentAt: s.lastMessageSentAt || null,
        health: {
            staleSince: s.staleConnectedSince || null,
            memoryMb: Math.round(process.memoryUsage().rss / (1024 * 1024))
        },
        rateLimitedUntil: s.upstreamRateLimitedUntil > Date.now() ? s.upstreamRateLimitedUntil : null,
        // Expose QR data URL so the frontend can fetch it via REST polling
        // when the SSE stream is blocked by a cloud load balancer / proxy.
        qr: s.currentQR || null
    };
}

/** Registry-wide counters for /health and capacity monitoring. */
function getSessionMetrics() {
    let connected = 0, initializing = 0, hibernated = 0;
    for (const s of sessions.values()) {
        if (s.isConnected) connected++;
        else if (s.isInitializing) initializing++;
        if (s.isHibernated) hibernated++;
    }
    return {
        sessions: sessions.size,
        connected,
        initializing,
        hibernated,
        maxConcurrent: MAX_CONCURRENT_SESSIONS,
        idleTimeoutMs: SESSION_IDLE_TIMEOUT_MS,
        hibernationEnabled: HIBERNATION_ENABLED,
        sseClients: totalSseClients,
        maxSseClients: MAX_SSE_CLIENTS_TOTAL
    };
}

function getChromeProcessCount(s) {
    if (!s) return 0;
    if (typeof s._mockChromeProcessCount === 'number') {
        return s._mockChromeProcessCount;
    }
    const pid = s.browserPid || (s.client?.pupBrowser?.process ? s.client.pupBrowser.process()?.pid : null);
    if (!pid || typeof pid !== 'number') return 0;
    try {
        process.kill(pid, 0);
    } catch (_) {
        return 0;
    }
    try {
        if (process.platform === 'win32') {
            const { execSync } = require('child_process');
            const out = execSync(`powershell -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid} or ParentProcessId = ${pid}').Count"`, { encoding: 'utf8', timeout: 3000 });
            const count = parseInt(out.trim(), 10);
            return Number.isFinite(count) && count > 0 ? count : 1;
        } else {
            const { execSync } = require('child_process');
            const out = execSync(`pgrep -P ${pid} 2>/dev/null || true`, { encoding: 'utf8', timeout: 2000 });
            const children = out.trim().split('\n').filter(Boolean);
            return 1 + children.length;
        }
    } catch (_) {
        return 1;
    }
}

async function getDebugState(userId) {
    const s = getSession(Number(userId), false);
    const storedState = getStatus(userId);
    let liveState = null;
    if (s && s.client && typeof s.client.getState === 'function') {
        try {
            liveState = await Promise.race([
                s.client.getState(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 2000))
            ]);
        } catch (e) {
            liveState = `ERROR: ${e.message}`;
        }
    }

    const rawPhone = s?.client?.info?.wid?.user || storedState.phone || null;
    const linkedNumber = rawPhone ? maskPhone(rawPhone) : null;

    const messageListeners = s?.client && typeof s.client.listenerCount === 'function'
        ? s.client.listenerCount('message')
        : 0;
    const messageCreateListeners = s?.client && typeof s.client.listenerCount === 'function'
        ? s.client.listenerCount('message_create')
        : 0;
    const messageAckListeners = s?.client && typeof s.client.listenerCount === 'function'
        ? s.client.listenerCount('message_ack')
        : 0;

    const activeTimers = {
        keepAlive: !!(s && s.keepAliveTimer),
        watchdog: !!(s && s.watchdogTimer),
        initWatchdog: !!(s && s.initWatchdog),
        qrTimeout: !!(s && s.qrTimeout),
        restartTimer: !!(s && s.restartTimer),
        hibernation: !!(s && s.hibernationTimer)
    };

    const chromeProcessCount = getChromeProcessCount(s);
    const tracker = getLinkingTracker(userId);
    const lastEvent = tracker ? tracker.lastEvent : null;
    const lastEventAgeSec = tracker && tracker.lastEventAt ? Math.round((Date.now() - tracker.lastEventAt) / 1000) : null;
    const currentQRHash = tracker ? tracker.currentQRHash : null;
    const qrCounter = tracker ? tracker.qrCounter : 0;

    return {
        storedState,
        liveState,
        readyFired: !!(s && s.isConnected),
        linkedNumber,
        listenerCounts: {
            message: messageListeners,
            message_create: messageCreateListeners,
            message_ack: messageAckListeners
        },
        inboundEventCount: tracker ? tracker.inboundEventCount : 0,
        lastInboundEventAt: tracker ? tracker.lastInboundEventAt : null,
        lastInboundStage: tracker ? tracker.lastInboundStage : null,
        lastInboundReason: tracker ? tracker.lastInboundReason : null,
        lastFrameNavigationAt: tracker ? tracker.lastFrameNavigationAt : null,
        readyAt: tracker ? tracker.readyAt : null,
        clientGeneration: tracker ? tracker.clientGeneration : 0,
        activeTimers,
        userDisconnected: !!(s && s.userDisconnected),
        isInitializing: !!(s && s.isInitializing),
        chromeProcessCount,
        lastEvent,
        lastEventAgeSec,
        currentQRHash,
        qrCounter
    };
}


/**
 * Sends a text message on behalf of one account.
 *
 * The chat id is built here from digits only, so the destination cannot be
 * steered to a group, a broadcast list, or a raw internal WhatsApp id by
 * whatever the caller passed in. validate.normalizePhone enforces the same
 * shape at the API boundary; this is the second gate, because the scheduler
 * and outreach also reach this function with data read back out of the
 * database.
 */
/**
 * Resolves the destination chat ID using the official WhatsApp Web client API
 * (getNumberId) when available, which ensures multi-device accounts have their
 * internal LID/WID registered before messages or media are dispatched.
 */
async function resolveDestinationChatId(client, phone) {
    if (!phone) {
        const err = new Error('Recipient phone number is required');
        err.code = 'INVALID_RECIPIENT';
        err.status = 400;
        throw err;
    }

    const rawStr = String(phone).trim();
    if (rawStr.includes('@')) {
        const [u, server] = rawStr.split('@');
        const cleanUser = u.replace(/\D/g, '');
        if (cleanUser && (server === 'c.us' || server === 'lid')) {
            return `${cleanUser}@${server}`;
        }
    }

    const digits = rawStr.replace(/\D/g, '');
    if (digits.length < 7 || digits.length > 15 || /^0+$/.test(digits) || /^910+$/.test(digits)) {
        const err = new Error(`Invalid destination phone number: ${phone}`);
        err.code = 'INVALID_RECIPIENT';
        err.status = 400;
        throw err;
    }

    if (!client || typeof client.getNumberId !== 'function') {
        return digits.length >= 14 ? `${digits}@lid` : `${digits}@c.us`;
    }

    // 1. Direct getNumberId
    try {
        const numberId = await client.getNumberId(digits);
        if (numberId && numberId._serialized) {
            return numberId._serialized;
        }
    } catch (_) { }

    // 2. 10-digit national number (e.g. India prefix 91)
    if (digits.length === 10) {
        try {
            const numberIdWith91 = await client.getNumberId('91' + digits);
            if (numberIdWith91 && numberIdWith91._serialized) {
                return numberIdWith91._serialized;
            }
        } catch (_) { }
    }

    // 3. Leading zero 11-digit number
    if (digits.startsWith('0') && digits.length === 11) {
        try {
            const numberIdWith91 = await client.getNumberId('91' + digits.slice(1));
            if (numberIdWith91 && numberIdWith91._serialized) {
                return numberIdWith91._serialized;
            }
        } catch (_) { }
    }

    // 4. Multi-device LID resolution (14-15 digits, e.g. 227105572937810)
    if (digits.length >= 14) {
        try {
            if (typeof client.getContactById === 'function') {
                const contact = await client.getContactById(`${digits}@lid`).catch(() => null);
                if (contact) {
                    if (contact.number && /^\d{7,15}$/.test(contact.number)) {
                        const numId = await client.getNumberId(contact.number).catch(() => null);
                        if (numId && numId._serialized) return numId._serialized;
                        return `${contact.number}@c.us`;
                    }
                    // A raw LID is an internal WhatsApp identifier, not a
                    // dialable phone number.  whatsapp-web.js may return a
                    // Contact for it, but trying to start a new media chat
                    // with that LID can crash inside its getChat() path.
                    // Only use a resolved, ordinary WhatsApp JID here.
                    if (contact.id && /@c\.us$/i.test(contact.id._serialized || '')) {
                        return contact.id._serialized;
                    }
                }
            }
            if (typeof client.getChatById === 'function') {
                const lidChat = await client.getChatById(`${digits}@lid`).catch(() => null);
                if (lidChat && lidChat.id && /@c\.us$/i.test(lidChat.id._serialized || '')) {
                    return lidChat.id._serialized;
                }
            }
        } catch (_) { }
    }

    // 5. Existing chat check
    try {
        if (typeof client.getChatById === 'function') {
            const chat = await client.getChatById(`${digits}@c.us`).catch(() => null);
            if (chat && chat.id && chat.id._serialized) {
                return chat.id._serialized;
            }
        }
    } catch (_) { }

    // Fallback: If 10 digits or 12 digits (+91...) and not found on WA, reject with clean descriptive error
    if (digits.length === 10) {
        const err = new Error(`Recipient +91${digits} is not registered on WhatsApp`);
        err.code = 'RECIPIENT_NOT_ON_WHATSAPP';
        err.status = 400;
        throw err;
    }

    if (digits.length === 12 && digits.startsWith('91')) {
        const err = new Error(`Recipient +${digits} is not registered on WhatsApp`);
        err.code = 'RECIPIENT_NOT_ON_WHATSAPP';
        err.status = 400;
        throw err;
    }

    // A 14-15 digit value without a resolved c.us JID is an internal LID,
    // not a number we can safely start a new conversation with.  Sending it
    // to whatsapp-web.js causes its internal getChat() call to throw.
    if (digits.length >= 14) {
        const err = new Error('Recipient WhatsApp LID could not be resolved to a sendable phone number. Update this contact with its full phone number, including country code.');
        err.code = 'RECIPIENT_UNRESOLVABLE';
        err.status = 400;
        throw err;
    }

    return `${digits}@c.us`;
}

async function sendTextMessage(userId, phone, text) {
    const s = getSession(Number(userId), false);
    if (!s || !s.isConnected || !s.client) {
        const err = new Error('WhatsApp client is not connected');
        err.code = 'WA_NOT_CONNECTED';
        err.status = 409;
        throw err;
    }
    const chatId = await resolveDestinationChatId(s.client, phone);
    try {
        const res = await s.client.sendMessage(chatId, String(text));
        s.lastMessageSentAt = Date.now();
        s.lastActivityAt = s.lastMessageSentAt;
        return res;
    } catch (err) {
        // If "No LID for user" occurs when sending to @c.us for an LID contact, retry with @lid
        if (/No LID for user/i.test(err.message) && chatId.endsWith('@c.us')) {
            const digits = chatId.replace(/\D/g, '');
            if (digits.length >= 14) {
                const res = await s.client.sendMessage(`${digits}@lid`, String(text));
                s.lastMessageSentAt = Date.now();
                s.lastActivityAt = s.lastMessageSentAt;
                return res;
            }
        }
        throw err;
    }
}

/**
 * Sends a media file on behalf of one account.
 *
 * @param {number} userId
 * @param {string} phone   — digits only (normalised by caller)
 * @param {object} opts
 *   @param {string} opts.base64Data  — base64-encoded file content
 *   @param {string} opts.mimeType    — MIME type (e.g. 'application/pdf')
 *   @param {string} opts.fileName    — file name shown to recipient
 *   @param {string} [opts.caption]   — optional message caption
 *
 * Returns the whatsapp-web.js result object (has .id._serialized).
 */
async function sendMediaMessage(userId, phone, { base64Data, mimeType, fileName, caption = '', sendMediaAsDocument = false }) {
    const s = getSession(Number(userId), false);
    if (!s || !s.isConnected || !s.client) {
        const err = new Error('WhatsApp client is not connected');
        err.code = 'WA_NOT_CONNECTED';
        err.status = 409;
        throw err;
    }
    const chatId = await resolveDestinationChatId(s.client, phone);
    const { MessageMedia } = require('whatsapp-web.js');
    const media = new MessageMedia(mimeType, base64Data, fileName);
    const opts = {};
    if (caption) opts.caption = String(caption).trim();
    if (sendMediaAsDocument || (mimeType && mimeType.toLowerCase().trim() === 'application/pdf')) {
        opts.sendMediaAsDocument = true;
    }
    try {
        const res = await s.client.sendMessage(chatId, media, opts);
        s.lastMessageSentAt = Date.now();
        s.lastActivityAt = s.lastMessageSentAt;
        return res;
    } catch (err) {
        if (/No LID for user/i.test(err.message) && chatId.endsWith('@c.us')) {
            const digits = chatId.replace(/\D/g, '');
            if (digits.length >= 14) {
                const res = await s.client.sendMessage(`${digits}@lid`, media, opts);
                s.lastMessageSentAt = Date.now();
                s.lastActivityAt = s.lastMessageSentAt;
                return res;
            }
        }
        throw err;
    }
}

module.exports = {
    initWhatsAppClient,
    setMockAllowedForTesting,
    destroyClientForUser,
    destroyAllClients,
    addSSEClient,
    getSession,
    getConnectedSession,
    getClient,
    getStatus,
    getDebugState,
    getChromeProcessCount,
    getSessionMetrics,
    sendTextMessage,
    sendText: sendTextMessage,
    sendMediaMessage,
    resolveDestinationChatId,
    authDataPath,
    MAX_CONCURRENT_SESSIONS,
    MAX_SSE_CLIENTS_PER_USER,
    MAX_SSE_CLIENTS_TOTAL,
    handlePageNavigation,
    scheduleCooldownRecovery,
    _clearRecentInboundMsgIdsForTesting: () => recentInboundMsgIds.clear(),
    _resolveInboundMessageIdForTesting: resolveInboundMessageId,
    _isDuplicateInboundMsgForTesting: isDuplicateInboundMsg,
    _scheduleRestartForTesting: scheduleRestart,
    _safeDestroyClientForTesting: safeDestroyClient,
    _recordUpstreamRateLimitForTesting: recordUpstreamRateLimit,
    _constantsForTesting: { MAX_CRASHES_BEFORE_GIVING_UP, MAX_RESTART_DELAY_MS, UPSTREAM_RATE_LIMIT_COOLDOWN_MS }
};



