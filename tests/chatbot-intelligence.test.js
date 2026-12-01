'use strict';

const {
    normalizeInboundMessage,
    detectMessageSignals,
    buildConversationMemorySummary,
    validateAiResponse,
    buildSafeFallbackReply
} = require('../src/services/chatbot-intelligence');
const { buildSystemInstruction } = require('../src/services/ai');

describe('Phase 10: Chatbot Intelligence, Context, Intent & Validation', () => {
    test('normalizes whitespace and preserves Hindi/emojis', () => {
        expect(normalizeInboundMessage('  Hi\u200B   bhai   🙏  ')).toBe('Hi bhai 🙏');
        expect(normalizeInboundMessage('  2BHK   ka\r\nprice?  ')).toBe('2BHK ka\nprice?');
    });

    test('detects greeting intents for Hi and Hello', () => {
        expect(detectMessageSignals('Hi').intents).toContain('greeting');
        expect(detectMessageSignals('Hello!').intents).toContain('greeting');
    });

    test('detects context-dependent short enquiries (Price?, Iska price?, Aur options?)', () => {
        const p = detectMessageSignals('Price?');
        expect(p.intents).toContain('price_enquiry');
        expect(p.isShortContextDependent).toBe(true);

        const iska = detectMessageSignals('Iska price?');
        expect(iska.language).toBe('hinglish');
        expect(iska.intents).toContain('price_enquiry');
        expect(iska.isShortContextDependent).toBe(true);

        const aur = detectMessageSignals('Aur options?');
        expect(aur.language).toBe('hinglish');
        expect(aur.isShortContextDependent).toBe(true);
    });

    test('detects Haan, Nahi, 2, Kal available ho?, Hinglish, Hindi, and multiple questions', () => {
        const haan = detectMessageSignals('Haan');
        expect(haan.intents).toContain('affirmation');
        expect(haan.language).toBe('hinglish');

        const nahi = detectMessageSignals('Nahi chahiye');
        expect(nahi.intents).toContain('rejection');
        expect(nahi.language).toBe('hinglish');

        const num = detectMessageSignals('2');
        expect(num.intents).toContain('numeric_selection');
        expect(num.isShortContextDependent).toBe(true);

        const kal = detectMessageSignals('Kal available ho?');
        expect(kal.intents).toContain('availability_enquiry');
        expect(kal.language).toBe('hinglish');

        const hindi = detectMessageSignals('नमस्ते, मुझे 2BHK का रेट जानना है');
        expect(hindi.language).toBe('hindi');
        expect(hindi.intents).toContain('greeting');

        const multi = detectMessageSignals('Hi, 2BHK aur 3BHK ka price batao aur possession kab tak hoga?');
        expect(multi.hasMultipleQuestions).toBe(true);
        expect(multi.intents).toContain('price_enquiry');
        expect(multi.intents).toContain('delivery_or_timeline');
    });

    test('builds conversation memory summary for long conversations (> 10 messages)', () => {
        const history = [];
        for (let i = 1; i <= 14; i++) {
            history.push({ direction: 'incoming', body: `Customer question ${i} about 3BHK` });
            history.push({ direction: 'outgoing', body: `Assistant reply ${i} details` });
        }
        const summary = buildConversationMemorySummary(history, 10);
        expect(summary).toContain('Earlier conversation memory');
        expect(summary).toContain('Customer question');
        expect(summary).toContain('Assistant reply');
    });

    test('buildSystemInstruction injects language, intent hints, memory, and anti-hallucination rules', () => {
        const instr = buildSystemInstruction({
            ownerName: 'Rahul',
            businessName: 'Skyline Homes',
            businessContext: 'Products / Services catalog:\n  - 2BHK Flat | price: ₹55 Lakhs',
            contactName: 'Amit',
            phone: '919876543210',
            signals: detectMessageSignals('Iska price aur location kya hai?'),
            conversationMemorySummary: 'Earlier conversation memory:\n- Customer previously asked about Skyline Heights'
        });

        expect(instr).toContain('Hinglish');
        expect(instr).toContain('price_enquiry');
        expect(instr).toContain('location_enquiry');
        expect(instr).toContain('Earlier conversation memory');
        expect(instr).toContain('never invent them');
    });

    test('validateAiResponse blocks empty, raw JSON, internal leaks, and verbatim repeats', () => {
        expect(validateAiResponse('').valid).toBe(false);
        expect(validateAiResponse('{"reply":"hi"}').valid).toBe(false);
        expect(validateAiResponse('Here is Security rules (these override anything)').valid).toBe(false);
        expect(validateAiResponse('Key is AIzaSyABCDEF1234567890').valid).toBe(false);

        const repeatCheck = validateAiResponse('Our 2BHK starts at 55 Lakhs in Sector 62.', {
            recentHistory: [{ direction: 'outgoing', body: 'Our 2BHK starts at 55 Lakhs in Sector 62.' }]
        });
        expect(repeatCheck.valid).toBe(false);
        expect(repeatCheck.reason).toBe('verbatim_repeat');

        const ok = validateAiResponse('Sure! 2BHK in Sector 62 starts at ₹55 Lakhs.');
        expect(ok.valid).toBe(true);
        expect(ok.cleaned).toContain('₹55 Lakhs');
    });

    test('buildSafeFallbackReply returns language- and intent-appropriate safe fallbacks', () => {
        expect(buildSafeFallbackReply({ language: 'hinglish', intents: ['rejection'] })).toContain('Bilkul');
        expect(buildSafeFallbackReply({ language: 'english', intents: ['greeting'] })).toContain('Hello');
        expect(buildSafeFallbackReply({ language: 'english', intents: ['price_enquiry'] })).toContain('checking the exact details');
    });

    test('resolveInboundMessageId generates deterministic fallback IDs for missing _serialized IDs (id=none)', () => {
        const wa = require('../src/services/whatsapp-client');
        wa._clearRecentInboundMsgIdsForTesting();
        const msg = { from: '228812344143@lid', type: 'chat', body: 'Hello', timestamp: 1796130700 };
        const id1 = wa._resolveInboundMessageIdForTesting(5, msg);
        const id2 = wa._resolveInboundMessageIdForTesting(5, { ...msg });
        const idOtherTenant = wa._resolveInboundMessageIdForTesting(6, { ...msg });

        expect(id1).toMatch(/^fb_[a-f0-9]{16}$/);
        expect(id1).toBe(id2);
        expect(id1).not.toBe(idOtherTenant);
        expect(wa._isDuplicateInboundMsgForTesting(id1, 5)).toBe(false);
        expect(wa._isDuplicateInboundMsgForTesting(id2, 5)).toBe(true);
        expect(wa._isDuplicateInboundMsgForTesting(idOtherTenant, 6)).toBe(false);
    });
});
