/**
 * chatbot-intelligence.js — Message normalization, intent & language detection,
 * conversation memory summarization, and AI response validation.
 *
 * Pure, deterministic, zero-network helpers so they run in <1ms per message
 * and can be unit-tested thoroughly without external API calls.
 */
'use strict';

const MAX_SUMMARY_CHARS = 1200;

/**
 * Normalizes an incoming WhatsApp text message while preserving emojis,
 * Hindi/Devanagari script, numbers, and punctuation needed for intent/context.
 */
function normalizeInboundMessage(rawText) {
    if (rawText == null) return '';
    return String(rawText)
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .trim();
}

/**
 * Detects language style (hindi | hinglish | english) and conversational intents
 * from the normalized message and recent history.
 */
function detectMessageSignals(rawText, recentHistory = []) {
    const text = normalizeInboundMessage(rawText);
    const lower = text.toLowerCase();

    // 1. Language detection
    const hasDevanagari = /[\u0900-\u097F]/.test(text);
    const hinglishTokens = /\b(kya|hai|hain|kitna|kitne|kaun|kaha|kahan|kab|kaise|kyu|kyun|iska|uska|isse|usko|ye|yeh|wo|woh|haan|han|ha|nahi|nhi|na|acha|achha|theek|thik|bhai|sir|ji|batao|bataye|bataiye|chahiye|lena|dena|kal|aaj|parso|aur|dusra|doosra|wala|wali|wale|samjha|samjho|mil|milega|sakta|sakti|ho|hoga|hogi|karna|karo|krna|kro|price\s+batao)\b/i;

    let language = 'english';
    if (hasDevanagari) {
        language = 'hindi';
    } else if (hinglishTokens.test(lower)) {
        language = 'hinglish';
    }

    // 2. Intent detection (multi-intent supported)
    const intents = new Set();

    if (/^(hi+|hlo+|hello+|hey+|helo+|namaste|namaskar|hola|good\s*(morning|afternoon|evening)|gm|ge|hii+)[!.,\s]*$/i.test(lower) ||
        /\b(hi|hello|hey|namaste|namaskar)\b/i.test(lower) ||
        /(नमस्ते|नमस्कार|हैलो|प्रणाम)/.test(text)) {
        intents.add('greeting');
    }

    if (/\b(price|cost|rate|rates|amount|budget|kitna|kitne|kya\s*rate|charge|charges|fee|fees|pricing|rs|inr|lakh|lakhs|crore|cr)\b/i.test(lower) ||
        /₹|price\?/i.test(lower) ||
        /(रेट|कीमत|दाम|प्राइस|कितना|कितने)/.test(text)) {
        intents.add('price_enquiry');
    }

    if (/\b(available|availability|stock|vacant|khali|milega|mil\s*jayega|kal\s*(ho|available)|aaj\s*(ho|available)|open|slot|slots)\b/i.test(lower)) {
        intents.add('availability_enquiry');
    }

    if (/\b(book|booking|appointment|schedule|visit|site\s*visit|meeting|demo|call\s*kar|call\s*schedule|dekhna\s*hai)\b/i.test(lower)) {
        if (/\b(cancel|hatao|band|mat\s*karo|cancel\s*kar)\b/i.test(lower)) {
            intents.add('appointment_cancel');
        } else if (/\b(reschedule|change\s*time|shift|postpone|aage\s*badha)\b/i.test(lower)) {
            intents.add('appointment_reschedule');
        } else {
            intents.add('appointment_booking');
        }
    } else if (/\b(cancel\s*(my\s*)?(appointment|visit|meeting|booking))\b/i.test(lower)) {
        intents.add('appointment_cancel');
    } else if (/\b(reschedule)\b/i.test(lower)) {
        intents.add('appointment_reschedule');
    }

    if (/\b(location|address|where|kaha|kahan|kidhar|map|directions|sector|city|area|locality)\b/i.test(lower)) {
        intents.add('location_enquiry');
    }

    if (/\b(deliver|delivery|shipping|dispatch|possession|ready\s*to\s*move|kab\s*tak|kitne\s*din|timeline)\b/i.test(lower)) {
        intents.add('delivery_or_timeline');
    }

    if (/\b(order|status|track|invoice|bill|payment)\b/i.test(lower)) {
        intents.add('order_enquiry');
    }

    if (/\b(complaint|issue|problem|broken|damaged|not\s*working|kharab|galat|bekar|refund)\b/i.test(lower)) {
        intents.add('complaint');
    }

    if (/\b(human|agent|person|owner|manager|call\s*me|baat\s*karni|real\s*person|executive|team)\b/i.test(lower)) {
        intents.add('human_assistance');
    }

    if (/^(no|nope|nah|nahi|nhi|na|not\s*interested|nahi\s*chahiye|mat\s*bhejo|rehne\s*do|chhodo)[!.,\s]*$/i.test(lower) ||
        /\b(not\s*interested|nahi\s*chahiye|rehne\s*do)\b/i.test(lower)) {
        intents.add('rejection');
    }

    if (/^(ok|okay|k|kk|acha|achha|thik|theek|thik\s*hai|theek\s*hai|hmm+|hm+|yes|yeah|yep|yup|haan|han|ha|ji|sure|done|fine|noted|thanks|thank\s*you|shukriya|dhanyawad|👍|👌|🙏)+[!.,\s]*$/i.test(lower)) {
        if (/^(yes|yeah|yep|yup|haan|han|ha|ji|sure)[!.,\s]*$/i.test(lower)) {
            intents.add('affirmation');
        } else {
            intents.add('acknowledgement');
        }
    }

    if (/^\d{1,2}$/.test(lower)) {
        intents.add('numeric_selection');
    }

    if (/(\d+\s*bhk|\bbhk\b|\b(flat|villa|plot|property|project|product|service|plan|package|details|brochure|floor\s*plan|feature|features|spec|specs|aur\s*options|other\s*options|dusra|doosra)\b)/i.test(lower)) {
        intents.add('product_enquiry');
    }

    // Check for anaphoric / short context-dependent messages
    const isShortContextDependent =
        text.length <= 30 && (
            intents.has('numeric_selection') ||
            intents.has('affirmation') ||
            intents.has('acknowledgement') ||
            intents.has('rejection') ||
            /\b(iska|uska|is|that|this|same|previous|aur|dusra|doosra|price|rate|location|kab|kal)\b/i.test(lower)
        );

    const questionMarks = (text.match(/\?/g) || []).length;
    const hasMultipleQuestions = questionMarks > 1 || (intents.size >= 2 && /\b(and|aur|also|bhi)\b/i.test(lower));

    if (intents.size === 0) {
        if (recentHistory && recentHistory.length > 0 && text.length <= 40) {
            intents.add('follow_up');
        } else {
            intents.add('general_enquiry');
        }
    }

    return {
        normalizedText: text,
        language,
        intents: Array.from(intents),
        isShortContextDependent,
        hasMultipleQuestions
    };
}

/**
 * Summarizes older conversation turns (beyond the verbatim recent window)
 * into a compact, structured memory block so long chats retain key facts
 * without blowing up prompt tokens.
 */
function buildConversationMemorySummary(conversationHistory = [], verbatimWindow = 10) {
    const valid = (conversationHistory || []).filter(m => m && typeof m.body === 'string' && m.body.trim() !== '');
    if (valid.length <= verbatimWindow) return '';

    const older = valid.slice(0, valid.length - verbatimWindow);
    const customerPoints = [];
    const botPoints = [];

    for (const m of older) {
        const clean = normalizeInboundMessage(m.body).replace(/\s+/g, ' ').slice(0, 140);
        if (!clean) continue;
        if (m.direction === 'incoming') {
            customerPoints.push(clean);
        } else {
            botPoints.push(clean);
        }
    }

    const lines = ['Earlier conversation memory (before the latest messages):'];
    if (customerPoints.length) {
        lines.push(`- Customer previously asked/mentioned: ${customerPoints.slice(-4).join(' | ')}`);
    }
    if (botPoints.length) {
        lines.push(`- Assistant previously shared/asked: ${botPoints.slice(-3).join(' | ')}`);
    }
    const joined = lines.join('\n');
    return joined.length > MAX_SUMMARY_CHARS ? `${joined.slice(0, MAX_SUMMARY_CHARS)}…` : joined;
}

/**
 * Validates an AI-generated reply before delivery to prevent empty replies,
 * prompt/secret leaks, raw JSON dumps, or verbatim repetition of the last bot message.
 */
function validateAiResponse(replyText, { recentHistory = [], intents = [] } = {}) {
    if (!replyText || typeof replyText !== 'string') {
        return { valid: false, reason: 'empty_response', cleaned: '' };
    }

    let cleaned = replyText.trim();
    if (!cleaned) {
        return { valid: false, reason: 'empty_response', cleaned: '' };
    }

    // Strip accidental outer markdown code fences if the model wrapped plain text
    cleaned = cleaned.replace(/^```(?:\w+)?\s*\n?([\s\S]*?)\n?```$/i, '$1').trim();

    // Reject prompt/internal leakage
    const leakPatterns = [
        /\bSecurity rules\s*\(these override/i,
        /\bsystemInstruction\b/i,
        /AIza[0-9A-Za-z_-]{15,}/,
        /\b(DATABASE_URL|SESSION_SECRET|TOKEN_ENCRYPTION_KEY)\b/
    ];
    if (leakPatterns.some(rx => rx.test(cleaned))) {
        return { valid: false, reason: 'internal_leak_detected', cleaned: '' };
    }

    // Reject raw JSON object output unless it's clearly not a JSON blob
    if (/^\{[\s\S]*\}$/.test(cleaned) && /"\w+"\s*:/.test(cleaned)) {
        return { valid: false, reason: 'raw_json_output', cleaned: '' };
    }

    // Reject verbatim repeat of the immediately preceding outgoing assistant message
    // (unless it's a very short acknowledgement)
    const lastOutgoing = [...(recentHistory || [])]
        .reverse()
        .find(m => m && m.direction === 'outgoing' && typeof m.body === 'string');
    if (lastOutgoing && cleaned.length > 25) {
        const prevNorm = normalizeInboundMessage(lastOutgoing.body).toLowerCase();
        const currNorm = normalizeInboundMessage(cleaned).toLowerCase();
        if (prevNorm === currNorm) {
            return { valid: false, reason: 'verbatim_repeat', cleaned: '' };
        }
    }

    return { valid: true, reason: 'ok', cleaned };
}

/**
 * Produces a polite, safe fallback response when AI validation fails or Gemini is unavailable,
 * tailored to the customer's detected language & intent without fabricating any facts.
 */
function buildSafeFallbackReply({ language = 'english', intents = [] } = {}) {
    if (intents.includes('rejection')) {
        return language === 'english'
            ? 'Understood, thank you for letting me know! Feel free to reach out anytime if you need anything.'
            : 'Bilkul, samajh gaya! Jab bhi aapko zaroorat ho, aap message kar sakte hain.';
    }
    if (intents.includes('acknowledgement')) {
        return language === 'english'
            ? 'Thank you! Let me know if you have any questions.'
            : 'Ji bilkul! Koi bhi sawal ho to zaroor poochhein.';
    }
    if (intents.includes('greeting')) {
        return language === 'english'
            ? 'Hello! Thanks for reaching out. How can I help you today?'
            : 'Namaste! Message karne ke liye shukriya. Batayein, main aapki kaise madad kar sakta hoon?';
    }
    return language === 'english'
        ? "Thank you for your message! I'm checking the exact details for you and will get back to you shortly."
        : 'Aapke message ke liye shukriya! Main exact details check karke aapko jaldi update karta hoon.';
}

module.exports = {
    normalizeInboundMessage,
    detectMessageSignals,
    buildConversationMemorySummary,
    validateAiResponse,
    buildSafeFallbackReply
};
