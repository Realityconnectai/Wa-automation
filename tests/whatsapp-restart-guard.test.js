'use strict';

const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');

const mockSettings = new Map();
jest.mock('../src/services/database', () => ({
    getSetting: jest.fn(async (userId, key) => mockSettings.get(`${userId}:${key}`) || null),
    setSetting: jest.fn(async (userId, key, value) => mockSettings.set(`${userId}:${key}`, value)),
    getUserById: jest.fn(async () => ({ status: 'active', role: 'admin', wa_enabled: 1 })),
    logMessage: jest.fn(),
    updateMessageAckStatus: jest.fn()
}));
jest.mock('../src/services/chatbot', () => ({ processMessage: jest.fn() }));

const wa = require('../src/services/whatsapp-client');
const lib = require('whatsapp-web.js');
const db = require('../src/services/database');

describe('WhatsApp restart guards', () => {
    const user = { id: 98765 };

    beforeEach(() => {
        jest.useFakeTimers();
        mockSettings.clear();
        db.getSetting.mockImplementation(async (userId, key) => mockSettings.get(`${userId}:${key}`) || null);
        db.setSetting.mockImplementation(async (userId, key, value) => mockSettings.set(`${userId}:${key}`, value));
        lib.__reset();
        wa.setMockAllowedForTesting(true);
        const s = wa.getSession(user.id);
        s.destroyed = false;
        s.userDisconnected = false;
        s.isInitializing = false;
        s.isQueuedForInit = false;
        s.crashCount = 0;
        s.upstreamRateLimitedAt = null;
        s.upstreamRetryAfterMs = 0;
        s.upstreamRateLimitedUntil = 0;
        s.manualRateLimitAttemptAt = null;
        s.reliabilityStateLoaded = true;
    });

    afterEach(async () => {
        await wa.destroyClientForUser(user.id);
        wa.setMockAllowedForTesting(false);
        jest.useRealTimers();
    });

    test('automatic failures persist 1..10, cap normal delay, and trip the circuit breaker', async () => {
        const s = wa.getSession(user.id);
        const timerSpy = jest.spyOn(global, 'setTimeout');
        const randomSpy = jest.spyOn(Math, 'random').mockReturnValue(0.9999);

        for (let n = 1; n <= 10; n++) {
            await wa._scheduleRestartForTesting(user.id, 1);
            expect(s.crashCount).toBe(n);
        }
        expect(mockSettings.get(`${user.id}:wa_crash_count`)).toBe('10');
        expect(timerSpy.mock.calls.some(([, delay]) => delay > wa._constantsForTesting.MAX_RESTART_DELAY_MS)).toBe(false);

        await wa._scheduleRestartForTesting(user.id, 1);
        expect(s.crashCount).toBe(11);
        expect(mockSettings.get(`${user.id}:wa_crash_count`)).toBe('11');
        expect(s.restartTimer).toBeNull();
        expect(s.lastError).toMatch(/Stopped reconnecting/);

        randomSpy.mockRestore();
        timerSpy.mockRestore();
    });

    test('429 cooldown is persisted, blocks automatic init, and uses at least 30 minutes', async () => {
        const s = wa.getSession(user.id);
        const until = Date.now() + 45 * 60 * 1000;
        const timerSpy = jest.spyOn(global, 'setTimeout');
        wa._recordUpstreamRateLimitForTesting(s, { retryAfter: '2700' });
        await wa._scheduleRestartForTesting(user.id, 1, 'upstream_rate_limited');
        expect(timerSpy.mock.calls.some(call => call[1] >= wa._constantsForTesting.UPSTREAM_RATE_LIMIT_COOLDOWN_MS)).toBe(true);
        expect(Number(mockSettings.get(`${user.id}:upstream_rate_limited_until`))).toBeGreaterThanOrEqual(until);

        await wa.destroyClientForUser(user.id, { markUserDisconnected: false });
        const result = await wa.initWhatsAppClient(user.id);
        expect(result.accepted).toBe(false);
        expect(result.rateLimitedUntil).toBeGreaterThan(Date.now());
        expect(lib.__instances).toHaveLength(0);
        expect(wa.getStatus(user.id).rateLimitedUntil).toBeGreaterThan(Date.now());
        timerSpy.mockRestore();
    });

    test('HTTP-date Retry-After is parsed and takes precedence over the 30-minute minimum', async () => {
        const s = wa.getSession(user.id);
        const retryAt = new Date(Date.now() + 45 * 60 * 1000).toUTCString();
        wa._recordUpstreamRateLimitForTesting(s, { retryAfter: retryAt });
        await wa._scheduleRestartForTesting(user.id, 1, 'upstream_rate_limited');
        expect(s.upstreamRetryAfterMs).toBeGreaterThanOrEqual(44 * 60 * 1000);
        expect(s.upstreamRateLimitedUntil).toBeGreaterThanOrEqual(Date.now() + 44 * 60 * 1000);
    });

    test('manual Connect is blocked during an active persisted cooldown', async () => {
        const s = wa.getSession(user.id);
        s.crashCount = 4;
        mockSettings.set(`${user.id}:upstream_rate_limited_until`, String(Date.now() + 30 * 60 * 1000));
        const first = await wa.initWhatsAppClient(user.id, { manualConnect: true });
        expect(first.accepted).toBe(false);
        expect(first.code).toBe('WA_RATE_LIMITED');
        expect(first.retryAfterMs).toBeGreaterThan(0);
    });

    test('ready clears persisted failure state and stale generation events are ignored', async () => {
        await wa.initWhatsAppClient(user.id, { manualConnect: true });
        const s = wa.getSession(user.id);
        const client = lib.__last();
        s.crashCount = 4;
        s.upstreamRateLimitedUntil = Date.now() + 30 * 60 * 1000;
        s.gen++;
        client.becomeReady();
        expect(s.isConnected).toBe(false);

        s.gen--;
        client.becomeReady();
        expect(s.isConnected).toBe(true);
        expect(s.crashCount).toBe(0);
        expect(mockSettings.get(`${user.id}:wa_crash_count`)).toBe('0');
        expect(mockSettings.get(`${user.id}:upstream_rate_limited_until`)).toBe('0');
    });

    test('SSE plus Connect launches one browser', async () => {
        const req = new EventEmitter();
        req.headers = {};
        const res = new EventEmitter();
        res.setHeader = jest.fn();
        res.flushHeaders = jest.fn();
        res.write = jest.fn();
        res.end = jest.fn();
        wa.addSSEClient(user.id, req, res);
        await wa.initWhatsAppClient(user.id, { manualConnect: true });
        await jest.advanceTimersByTimeAsync(1);
        expect(lib.__instances).toHaveLength(1);
    });

    test('a 429 plus a module-load error never deletes auth, and explicit disconnect cancels backoff', async () => {
        const authDir = wa.authDataPath(user.id);
        fs.mkdirSync(authDir, { recursive: true });
        const marker = path.join(authDir, 'marker');
        fs.writeFileSync(marker, 'auth');

        await wa.initWhatsAppClient(user.id, { manualConnect: true });
        const client = lib.__last();
        const s = wa.getSession(user.id);
        wa._recordUpstreamRateLimitForTesting(s, { retryAfter: '120' });
        client.emit('error', new Error("Cannot find module 'WAWebSocketModel'"));
        await wa._scheduleRestartForTesting(user.id, 1, 'upstream_rate_limited');
        expect(fs.existsSync(marker)).toBe(true);
        expect(s.restartTimer).not.toBeNull();
        expect(s.crashCount).toBe(1);

        await wa.destroyClientForUser(user.id);
        expect(s.restartTimer).toBeNull();
        expect(s.crashCount).toBe(0);
        expect(mockSettings.get(`${user.id}:wa_crash_count`)).toBe('0');
        expect(fs.existsSync(marker)).toBe(true);
    });

    test('a reliability read failure defers automatic initialization without leaving it stuck', async () => {
        db.getSetting.mockRejectedValueOnce(new Error('database unavailable'));
        const result = await wa.initWhatsAppClient(user.id);
        const s = wa.getSession(user.id);
        expect(result).toMatchObject({ accepted: false, code: 'WA_RELIABILITY_STATE_UNAVAILABLE' });
        expect(s.isInitializing).toBe(false);
        expect(lib.__instances).toHaveLength(0);
    });

    test('a reliability write failure defers restart scheduling', async () => {
        const s = wa.getSession(user.id);
        db.setSetting.mockRejectedValueOnce(new Error('database unavailable'));
        await wa._scheduleRestartForTesting(user.id, 1);
        expect(s.restartTimer).toBeNull();
        expect(s.reliabilityStateLoaded).toBe(false);
    });

    test('cooldown expiry schedules exactly one guarded recovery and disconnect cancels it', async () => {
        const s = wa.getSession(user.id);
        const until = Date.now() + 1000;
        wa.scheduleCooldownRecovery(user.id, until);
        wa.scheduleCooldownRecovery(user.id, until);
        expect(jest.getTimerCount()).toBe(1);
        await wa.destroyClientForUser(user.id);
        expect(s.cooldownRecoveryTimer).toBeNull();
    });

    test('safe destroy clears its timeout on success, rejection, timeout, and repeated calls', async () => {
        const session = wa.getSession(user.id);
        session.client = { removeAllListeners: jest.fn(), destroy: jest.fn().mockResolvedValue(undefined) };
        await wa._safeDestroyClientForTesting(session);
        expect(jest.getTimerCount()).toBe(0);

        session.client = { removeAllListeners: jest.fn(), destroy: jest.fn().mockRejectedValue(new Error('destroy failed')) };
        await wa._safeDestroyClientForTesting(session);
        expect(jest.getTimerCount()).toBe(0);

        session.client = { removeAllListeners: jest.fn(), destroy: jest.fn(() => new Promise(() => {})) };
        const timedOut = wa._safeDestroyClientForTesting(session);
        await jest.advanceTimersByTimeAsync(4000);
        await timedOut;
        expect(jest.getTimerCount()).toBe(0);

        session.client = { removeAllListeners: jest.fn(), destroy: jest.fn().mockResolvedValue(undefined) };
        await wa._safeDestroyClientForTesting(session);
        session.client = { removeAllListeners: jest.fn(), destroy: jest.fn().mockResolvedValue(undefined) };
        await wa._safeDestroyClientForTesting(session);
        expect(jest.getTimerCount()).toBe(0);
    });
});
