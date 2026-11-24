'use strict';

const wa = require('../src/services/whatsapp-client');
const { getLinkingTracker } = require('../src/utils/wa-linking-logger');

describe('WhatsApp Navigation & Keep-Alive Reliability', () => {
    const userId = 77889;
    let s;
    let tracker;

    beforeEach(() => {
        wa.setMockAllowedForTesting(true);
        s = wa.getSession(userId);
        s.destroyed = false;
        s.userDisconnected = false;
        s.isInitializing = false;
        s.isConnected = true;
        s.gen = 1;
        s.docToken = 'token_abc123';
        s.docTimeOrigin = 1000.5;
        s.restartTimer = null;
        s.isVerifyingNavigation = false;
        s.isCheckingKeepAlive = false;
        s.transientKeepAliveFailures = 0;
        s.nonConnectedCount = 0;
        s.staleConnectedSince = null;

        tracker = getLinkingTracker(userId);
        tracker.reset();
    });

    afterEach(async () => {
        await wa.destroyClientForUser(userId);
        wa.setMockAllowedForTesting(false);
    });

    describe('handlePageNavigation', () => {
        test('benign SPA navigation with matching docToken does not trigger restart', async () => {
            const mockPage = {
                isClosed: () => false,
                evaluate: jest.fn().mockResolvedValue({
                    docToken: 'token_abc123',
                    timeOrigin: 1000.5,
                    readyState: 'complete',
                    hasStore: true,
                    socketConnected: true
                })
            };
            s.client = {
                pupPage: mockPage,
                pupBrowser: { isConnected: () => true },
                getState: jest.fn().mockResolvedValue('CONNECTED')
            };

            await wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/');

            expect(s.isConnected).toBe(true);
            expect(s.restartTimer).toBeNull();
            expect(tracker.lastEvent).toBe('NAV_BENIGN_SPA');
        });

        test('benign SPA navigation with matching timeOrigin and connected socket keeps session connected', async () => {
            const mockPage = {
                isClosed: () => false,
                evaluate: jest.fn().mockResolvedValue({
                    docToken: null,
                    timeOrigin: 1000.8,
                    readyState: 'complete',
                    hasStore: true,
                    socketConnected: true
                })
            };
            s.client = {
                pupPage: mockPage,
                pupBrowser: { isConnected: () => true },
                getState: jest.fn().mockResolvedValue('CONNECTED')
            };

            await wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/');

            expect(s.isConnected).toBe(true);
            expect(s.restartTimer).toBeNull();
            expect(tracker.lastEvent).toBe('NAV_BENIGN_SPA');
        });

        test('genuine document reload (mismatched token, no store, socket null) schedules restart', async () => {
            const mockPage = {
                isClosed: () => false,
                evaluate: jest.fn().mockResolvedValue({
                    docToken: 'brand_new_token',
                    timeOrigin: 9999.9,
                    readyState: 'complete',
                    hasStore: false,
                    socketConnected: false
                })
            };
            s.client = {
                pupPage: mockPage,
                pupBrowser: { isConnected: () => true },
                getState: jest.fn().mockResolvedValue(null)
            };

            await wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/');

            expect(s.isConnected).toBe(false);
            expect(tracker.lastEvent).toBe('NAV_RELOAD_DETECTED');
        });

        test('closed page triggers NAV_CONFIRMED_FAILURE and schedules clean restart', async () => {
            const mockPage = {
                isClosed: () => true,
                evaluate: jest.fn()
            };
            s.client = {
                pupPage: mockPage,
                pupBrowser: { isConnected: () => false },
                getState: jest.fn()
            };

            await wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/');

            expect(s.isConnected).toBe(false);
            expect(tracker.lastEvent).toBe('NAV_CONFIRMED_FAILURE');
        });

        test('overlapping navigation calls do not trigger concurrent verifications', async () => {
            let evalCalls = 0;
            const mockPage = {
                isClosed: () => false,
                evaluate: jest.fn(async () => {
                    evalCalls++;
                    await new Promise(r => setTimeout(r, 50));
                    return {
                        docToken: 'token_abc123',
                        timeOrigin: 1000.5,
                        readyState: 'complete',
                        hasStore: true,
                        socketConnected: true
                    };
                })
            };
            s.client = {
                pupPage: mockPage,
                pupBrowser: { isConnected: () => true },
                getState: jest.fn().mockResolvedValue('CONNECTED')
            };

            // Call simultaneously
            const p1 = wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/');
            const p2 = wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/');
            await Promise.all([p1, p2]);

            expect(evalCalls).toBe(1);
            expect(s.isConnected).toBe(true);
            expect(tracker.lastEvent).toBe('NAV_BENIGN_SPA');
        });
    });

    describe('getStatus resilience', () => {
        test('transient delay does not flip status to error prematurely', () => {
            s.isConnected = true;
            s.staleConnectedSince = Date.now() - 10000; // only 10s stale (threshold is 60s)

            const status = wa.getStatus(userId);
            expect(status.state).toBe('connected');
            expect(status.connected).toBe(true);
        });

        test('sustained stale connection beyond 60s flips status to error', () => {
            s.isConnected = true;
            s.staleConnectedSince = Date.now() - 65000; // > 60s stale

            const status = wa.getStatus(userId);
            expect(status.connected).toBe(false);
            expect(status.state).toBe('error');
        });
    });
});
