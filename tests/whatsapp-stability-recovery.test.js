'use strict';

const wa = require('../src/services/whatsapp-client');
const { getLinkingTracker } = require('../src/utils/wa-linking-logger');
const { ConversationQueue } = require('../src/utils/conversation-queue');

describe('WhatsApp Stability & Non-Destructive Recovery', () => {
    const userId = 88991;
    let s;
    let tracker;

    beforeEach(() => {
        wa.setMockAllowedForTesting(true);
        s = wa.getSession(userId);
        s.destroyed = false;
        s.userDisconnected = false;
        s.isInitializing = false;
        s.isConnected = true;
        s.connectionState = 'READY';
        s.gen = 1;
        s.docToken = 'token_initial';
        s.docTimeOrigin = 1000.0;
        s.restartTimer = null;
        s.isVerifyingNavigation = false;
        s.isRecoveringNavigation = false;
        s.reliabilityStateLoaded = true;
        tracker = getLinkingTracker(userId);
        tracker.reset();
    });

    afterEach(async () => {
        delete process.env.WA_NAV_RECOVERY_WAIT_MS;
        await wa.destroyClientForUser(userId);
        wa.setMockAllowedForTesting(false);
    });

    test('child-frame navigation is ignored without checking or restarting browser', async () => {
        const mainFrame = { name: 'main' };
        const childFrame = { name: 'iframe' };
        const mockPage = {
            isClosed: () => false,
            mainFrame: () => mainFrame,
            evaluate: jest.fn()
        };
        s.client = {
            pupPage: mockPage,
            getState: jest.fn()
        };

        await wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/iframe', childFrame);

        expect(mockPage.evaluate).not.toHaveBeenCalled();
        expect(s.isConnected).toBe(true);
        expect(s.restartTimer).toBeNull();
    });

    test('genuine reload recovers in-place without restarting Chrome when WWebJS & Socket recover', async () => {
        process.env.WA_NAV_RECOVERY_WAIT_MS = '5000';
        const mainFrame = { name: 'main' };
        let evalCount = 0;
        const mockPage = {
            isClosed: () => false,
            mainFrame: () => mainFrame,
            evaluate: jest.fn(async () => {
                evalCount++;
                if (evalCount === 1) {
                    return {
                        docToken: 'new_doc_token',
                        timeOrigin: 9999.0,
                        readyState: 'loading',
                        hasStore: false,
                        hasWWebJS: false,
                        socketConnected: false
                    };
                }
                return {
                    docToken: 'new_doc_token',
                    timeOrigin: 9999.0,
                    readyState: 'complete',
                    hasStore: true,
                    hasWWebJS: true,
                    socketConnected: true
                };
            })
        };
        s.client = {
            pupPage: mockPage,
            info: { wid: { user: '919876543210' } },
            getState: jest.fn().mockResolvedValue(null)
        };

        await wa.handlePageNavigation(userId, s, 'https://web.whatsapp.com/', mainFrame);

        expect(s.isConnected).toBe(true);
        expect(s.connectionState).toBe('READY');
        expect(s.restartTimer).toBeNull();
        expect(s.docToken).toBe('new_doc_token');
        expect(tracker.lastEvent).toBe('NAV_IN_PLACE_RECOVERED');
    });

    test('ConversationQueue defaults to >= 85000ms timeout for Gemini fallback headroom', () => {
        const q = new ConversationQueue();
        const spy = jest.spyOn(global, 'setTimeout');
        const p = q.enqueue(1, '919999999999', async () => 'ok');
        return p.then((res) => {
            expect(res).toBe('ok');
            const timeoutCall = spy.mock.calls.find(([, ms]) => ms === 85000);
            expect(timeoutCall).toBeDefined();
            spy.mockRestore();
        });
    });
});
