const {
    getChatbotRules, incrementRuleHitCount, getSetting, getConversation,
    logMessage, getUserById, getMonthlyOutgoingCount,
    setContactOptOut, getContactOptOutStatus, isConversationAiPaused,
    cancelScheduledMessagesForPhone
} = require('./database');
const { generateReply } = require('./ai');
const { scheduleAutoAnalysis } = require('./lead-analyzer');
const { safeRegexTest } = require('../utils/validate');
const { conversationQueue } = require('../utils/conversation-queue');
const { tryBrochureDrop } = require('./brochure-drop');
const { getLinkingTracker } = require('../utils/wa-linking-logger');
const { normalizeInboundMessage, detectMessageSignals } = require('./chatbot-intelligence');

const chatbotMetrics = {
    inboundTotal: 0,
    processedSuccess: 0,
    deliveredSuccess: 0,
    aiFailed: 0,
    fallbackUsed: 0,
    totalLatencyMs: 0,
    avgLatencyMs: 0
};

function getChatbotMetrics() {
    return { ...chatbotMetrics };
}

// ─── Anti-Ban Rate Limiting ─────────────────────────────────
const userRateLimits = new Map();

// Configurable via environment. Defaults keep existing behaviour (10/min).
// CHATBOT_RATE_LIMIT_MAX  — max messages per window before throttling
// CHATBOT_RATE_LIMIT_WINDOW_MS — window size in milliseconds
const RATE_LIMIT_MAX       = Math.max(1, parseInt(process.env.CHATBOT_RATE_LIMIT_MAX,       10) || 10);
const RATE_LIMIT_WINDOW_MS = Math.max(5000, parseInt(process.env.CHATBOT_RATE_LIMIT_WINDOW_MS, 10) || 60000);

// Default throttle reply — can be overridden per-tenant via the
// 'chatbot_throttle_reply' setting key.
const DEFAULT_THROTTLE_REPLY =
    process.env.CHATBOT_THROTTLE_REPLY ||
    "You're sending messages very quickly — I'll be right with you! 🙏";

// Tracks whether a throttle reply has already been sent in the current window
// so we send at most one per window per sender.
// key: `${userId}:${phone}` → timestamp of last throttle-reply sent
const throttleReplySentAt = new Map();

// Bounded, time-aware sweep of expired rate limits and throttle replies.
function cleanupExpiredRateLimits(now = Date.now()) {
    for (const [key, data] of userRateLimits) {
        if (now - data.firstMsgTime > RATE_LIMIT_WINDOW_MS) userRateLimits.delete(key);
    }
    for (const [key, sentAt] of throttleReplySentAt) {
        if (now - sentAt > RATE_LIMIT_WINDOW_MS) throttleReplySentAt.delete(key);
    }
}

let _rateLimitCleanup = setInterval(() => {
    cleanupExpiredRateLimits();
}, 60 * 1000);
_rateLimitCleanup.unref?.();

function stopChatbotCleanup() {
    if (_rateLimitCleanup) {
        clearInterval(_rateLimitCleanup);
        _rateLimitCleanup = null;
    }
}

// Hard bound on the map itself. An attacker who can send from many numbers
// (or a spam wave) would otherwise create one entry per sender between
// sweeps; 100k entries is far past any legitimate volume for one server.
const MAX_RATE_LIMIT_KEYS = 100000;

// How much conversation history to load for AI context. Last 10 turns are
// sent verbatim to Gemini; earlier turns (11..24) are compacted into a memory
// summary by chatbot-intelligence.js.
const AI_CONTEXT_MESSAGES = 24;

function isRateLimited(userId, phone) {
    const key = `${userId}:${phone}`;
    const now = Date.now();
    const limitData = userRateLimits.get(key) || { count: 0, firstMsgTime: now };

    // Reset window when it has expired
    if (now - limitData.firstMsgTime > RATE_LIMIT_WINDOW_MS) {
        limitData.count = 1;
        limitData.firstMsgTime = now;
    } else {
        limitData.count++;
    }

    if (userRateLimits.size >= MAX_RATE_LIMIT_KEYS && !userRateLimits.has(key)) {
        // Proactively evict expired entries before failing closed
        cleanupExpiredRateLimits(now);
        if (userRateLimits.size >= MAX_RATE_LIMIT_KEYS) {
            // Fail closed: refusing to auto-reply is the safe direction when
            // we're still tracking an implausible number of unexpired senders.
            return true;
        }
    }
    userRateLimits.set(key, limitData);

    return limitData.count > RATE_LIMIT_MAX;
}

/** True if this account has hit its plan's monthly outgoing-message cap (0 = unlimited). */
async function isOverPlanLimit(userId) {
    const account = await getUserById(userId);
    if (!account || !account.message_limit) return false;
    return (await getMonthlyOutgoingCount(userId)) >= account.message_limit;
}

/**
 * Matches one rule against incoming text.
 *
 * Extracted so the live path and the /chatbot/test preview cannot drift
 * apart — a preview that says "this matches" while the real path disagrees
 * is worse than no preview. The regex case goes through safeRegexTest,
 * which bounds input length; the pattern itself was already vetted against
 * catastrophic backtracking when the rule was saved (see
 * validate.assertSafeRegexSource). Rules stored before that check existed
 * still run through the same bounded matcher here.
 */
function ruleMatches(rule, text) {
    const keyword = String(rule.trigger_keyword || '').toLowerCase();
    if (keyword === '') return false;

    switch (rule.match_type) {
        case 'exact':      return text === keyword;
        case 'contains':   return text.includes(keyword);
        case 'startswith': return text.startsWith(keyword);
        case 'regex':      return safeRegexTest(rule.trigger_keyword, text);
        default:           return false;
    }
}

// ─── Human Simulation (Delay & Typing) ──────────────────────
async function safeReply(client, phone, responseText, msg = null, userId = null) {
    if (!responseText || !String(responseText).trim()) return;

    // Show typing indicator (best-effort, capped at 500ms so it never stalls the reply)
    if (msg && client && typeof msg.getChat === 'function') {
        try {
            await Promise.race([
                (async () => {
                    const chat = await msg.getChat();
                    if (chat && typeof chat.sendStateTyping === 'function') {
                        await chat.sendStateTyping();
                    }
                })(),
                new Promise(resolve => setTimeout(resolve, 500))
            ]);
        } catch (e) {
            // Typing state is cosmetic only — don't fail or stall the reply over it
        }
    }

    // Minimal natural pacing delay (default 0–250ms; override via CHATBOT_REPLY_DELAY_MS)
    const configuredDelay = process.env.CHATBOT_REPLY_DELAY_MS != null
        ? Math.max(0, parseInt(process.env.CHATBOT_REPLY_DELAY_MS, 10) || 0)
        : null;
    const delayMs = process.env.NODE_ENV === 'test'
        ? 10
        : (configuredDelay !== null ? configuredDelay : Math.floor(Math.random() * 250));
    if (delayMs > 0) {
        await new Promise(resolve => setTimeout(resolve, delayMs));
    }

    // Send reply — prefer msg.reply() to avoid WhatsApp LID format issues, fallback to active client
    try {
        if (msg && typeof msg.reply === 'function') {
            await msg.reply(responseText);
            return;
        } else if (client && typeof client.sendMessage === 'function') {
            const chatId = phone.includes('@') ? phone : `${phone}@c.us`;
            await client.sendMessage(chatId, responseText);
            return;
        } else if (userId) {
            const whatsappClient = require('./whatsapp-client');
            if (typeof whatsappClient.sendText === 'function') {
                await whatsappClient.sendText(userId, phone, responseText);
                return;
            }
        }
    } catch (sendErr) {
        console.error('   ❌ Primary reply failed, attempting fallback...', sendErr.message?.split('\n')[0]);
        if (userId) {
            try {
                const whatsappClient = require('./whatsapp-client');
                if (typeof whatsappClient.sendText === 'function') {
                    await whatsappClient.sendText(userId, phone, responseText);
                    return;
                }
            } catch (fallbackErr) {
                console.error('   ❌ Fallback via active client failed:', fallbackErr.message?.split('\n')[0]);
            }
        }
        if (client && msg && msg.from && typeof client.sendMessage === 'function') {
            await client.sendMessage(msg.from, responseText);
        } else {
            throw sendErr;
        }
    }
}

// ─── Process an incoming message through chatbot rules (serialized) ──────
function processMessage(userId, arg2, arg3, arg4 = '', arg5 = null, arg6 = null) {
    let phone, messageText, contactName, client, msg;
    if (typeof arg2 === 'object' && arg2 !== null) {
        msg = arg2;
        phone = (msg.from || '').replace(/@.*$/, '');
        messageText = msg.body || '';
        contactName = msg.senderName || msg.contactName || '';
        client = arg3 || null;
    } else {
        phone = arg2;
        messageText = arg3 || '';
        contactName = arg4 || '';
        client = arg5 || null;
        msg = arg6 || null;
    }
    const cleanPhone = String(phone || '').replace(/@.*$/, '');
    const cleanMsg = String(messageText || '');
    return conversationQueue.enqueue(userId, cleanPhone, () =>
        _processMessageInternal(userId, cleanPhone, cleanMsg, contactName, client, msg)
    );
}

async function _processMessageInternal(userId, phone, messageText, contactName = '', client = null, msg = null) {
    const startedAt = Date.now();
    chatbotMetrics.inboundTotal++;
    messageText = normalizeInboundMessage(messageText || '');
    phone = String(phone || '').replace(/@.*$/, '');
    const tracker = getLinkingTracker(userId);
    const signals = detectMessageSignals(messageText);
    console.log(`[STAGE:CHATBOT_START] [user ${userId}] ${maskPhone(phone)} (${messageText.length} chars, lang=${signals.language}, intents=${signals.intents.join(',')})`);
    tracker.onInboundStage('CHATBOT_START', `${maskPhone(phone)} (${messageText.length} chars, lang=${signals.language}, intents=${signals.intents.join(',')})`);

    // Always log incoming message to database
    try {
        await logMessage(userId, {
            phone,
            contactName,
            direction: 'incoming',
            body: messageText
        });
    } catch (dbErr) {
        console.error('   ⚠️ Failed to log incoming message to DB:', dbErr.message);
    }

    // Queue a debounced AI lead-analysis of this conversation (runs after the chat goes quiet)
    try {
        scheduleAutoAnalysis(userId, phone);
    } catch (analysisErr) {
        console.error('   ⚠️ Could not schedule lead analysis:', analysisErr.message);
    }

    const cleanText = (messageText || '').trim();

    // ── 0a. Compliance: Inbound STOP / UNSUBSCRIBE Keyword Handling ──
    if (/^(stop|unsubscribe|cancel|opt[-_\s]?out|quit|end)$/i.test(cleanText)) {
        console.log(`[STAGE:OPT_OUT] 🛑 [user ${userId}] Inbound opt-out from ${maskPhone(phone)}`);
        tracker.onInboundStage('OPT_OUT', maskPhone(phone));
        await setContactOptOut(userId, phone, true, 'Inbound STOP keyword');
        await cancelScheduledMessagesForPhone(userId, phone);
        const optOutReply = "You have been unsubscribed and will not receive further automated messages. Reply START to resubscribe.";
        try {
            await safeReply(client, phone, optOutReply, msg, userId);
            await logMessage(userId, { phone, contactName, direction: 'outgoing', body: optOutReply });
        } catch (e) {
            console.warn(`   ⚠️ [user ${userId}] Could not send opt-out reply:`, e.message?.split('\n')[0]);
        }
        return { replied: true, reason: 'opt_out' };
    }

    // ── 0b. Compliance: Inbound START / UNSTOP Keyword Handling (Opt back in) ──
    if (/^(start|unstop)$/i.test(cleanText)) {
        console.log(`[STAGE:OPT_IN] 🟢 [user ${userId}] Inbound opt-in from ${maskPhone(phone)}`);
        tracker.onInboundStage('OPT_IN', maskPhone(phone));
        await setContactOptOut(userId, phone, false, 'Inbound START keyword');
        const optInReply = "You have been resubscribed to messages. How can we help you today?";
        try {
            await safeReply(client, phone, optInReply, msg, userId);
            await logMessage(userId, { phone, contactName, direction: 'outgoing', body: optInReply });
        } catch (e) {
            console.warn(`   ⚠️ [user ${userId}] Could not send opt-in reply:`, e.message?.split('\n')[0]);
        }
        return { replied: true, reason: 'opt_in' };
    }

    // ── 0c. Compliance: If contact has opted out, suppress all automated replies ──
    const optOutStatus = await getContactOptOutStatus(userId, phone);
    if (optOutStatus && optOutStatus.is_opted_out) {
        console.log(`[STAGE:OPTED_OUT_SUPPRESS] 🔇 [user ${userId}] Contact ${maskPhone(phone)} opted out; auto-reply suppressed.`);
        tracker.onInboundStage('OPTED_OUT_SUPPRESS', maskPhone(phone));
        return { replied: false, reason: 'contact_opted_out' };
    }

    // ── 0d. Human Takeover / AI Pause Check ──
    if (await isConversationAiPaused(userId, phone)) {
        console.log(`[STAGE:AI_PAUSED] 🧑 [user ${userId}] Human takeover active for ${maskPhone(phone)}: auto-reply paused.`);
        tracker.onInboundStage('AI_PAUSED', maskPhone(phone));
        return { replied: false, reason: 'human_takeover' };
    }

    if (isRateLimited(userId, phone)) {
        console.warn(`[STAGE:RATE_LIMITED] ⚠️ [user ${userId}] Rate limit exceeded for ****${String(phone).slice(-4)}: reply suppressed.`);
        tracker.onInboundStage('RATE_LIMITED', maskPhone(phone));

        const rlKey = `${userId}:${phone}`;
        const now = Date.now();
        const lastThrottle = throttleReplySentAt.get(rlKey) || 0;
        if (now - lastThrottle > RATE_LIMIT_WINDOW_MS) {
            throttleReplySentAt.set(rlKey, now);
            try {
                const customReply = await getSetting(userId, 'chatbot_throttle_reply');
                const throttleText = (customReply && customReply.trim()) || DEFAULT_THROTTLE_REPLY;
                await safeReply(client, phone, throttleText, msg, userId);
                await logMessage(userId, { phone, contactName, direction: 'outgoing', body: throttleText });
            } catch (throttleErr) {
                console.warn(`   ⚠️ [user ${userId}] Could not send throttle reply (non-fatal):`, throttleErr.message?.split('\n')[0]);
            }
        }

        return { replied: false, reason: 'rate_limit' };
    }

    if (await isOverPlanLimit(userId)) {
        console.log(`[STAGE:PLAN_LIMIT] ⚠️ Account ${userId} hit monthly message limit — skipping auto-reply.`);
        tracker.onInboundStage('PLAN_LIMIT');
        return { replied: false, reason: 'plan_limit_reached' };
    }

    const chatbotEnabled = await getSetting(userId, 'chatbot_enabled');
    if (chatbotEnabled !== 'true') {
        console.log(`[STAGE:CHATBOT_DISABLED] [user ${userId}] Chatbot disabled for account.`);
        tracker.onInboundStage('CHATBOT_DISABLED');
        return { replied: false, reason: 'chatbot_disabled' };
    }

    const aiEnabled = await getSetting(userId, 'ai_enabled');
    const aiMode = (await getSetting(userId, 'ai_mode')) || 'ai_first';

    // ── 0. BROCHURE DROP (rule-based, no AI latency) ──
    // Runs BEFORE AI so real estate asset delivery is near-instant.
    const brochureDropEnabled = await getSetting(userId, 'brochure_drop_enabled');
    if (brochureDropEnabled !== 'false') {
        try {
            const dropResult = await tryBrochureDrop(
                userId, phone, contactName, messageText, client, msg, Date.now()
            );
            // If already sent recently within dedupe cooldown, do NOT treat as replied.
            // Fall through so the sender's follow-up question still gets an AI or rules reply!
            if (dropResult.handled && dropResult.action !== 'already_sent') {
                if (dropResult.elapsedMs != null) {
                    console.log(`[STAGE:BROCHURE_SENT] 📦 [user ${userId}] Brochure drop: ${dropResult.action} for "${dropResult.projectName || 'N/A'}" in ${dropResult.elapsedMs}ms`);
                }
                tracker.onInboundStage('BROCHURE_SENT', `${dropResult.action} for "${dropResult.projectName || 'N/A'}"`);
                return { replied: true, rule: 'brochure_drop', ...dropResult };
            }
            if (dropResult.action === 'already_sent') {
                console.log(`[STAGE:BROCHURE_DEDUPE_FALLTHROUGH] 📦 [user ${userId}] Brochure already sent to ${maskPhone(phone)} recently — continuing to AI/rules`);
                tracker.onInboundStage('BROCHURE_DEDUPE_FALLTHROUGH', maskPhone(phone));
            }
        } catch (dropErr) {
            console.warn('[STAGE:BROCHURE_ERROR] ⚠️ Brochure drop failed (non-fatal):', dropErr.message?.split('\n')[0]);
            tracker.onInboundStage('BROCHURE_ERROR', dropErr.message?.split('\n')[0]);
        }
    }

    // ── 1. AI-FIRST PERSONA MODE ──────
    let aiAttempted = false;
    if (aiEnabled === 'true' && aiMode === 'ai_first') {
        aiAttempted = true;
        const aiSystemPrompt = await getSetting(userId, 'ai_system_prompt');
        const recentHistory = await getConversation(userId, phone, { limit: AI_CONTEXT_MESSAGES });

        try {
            console.log(`[STAGE:AI_PERSONA_START] [user ${userId}] Calling Gemini for ${maskPhone(phone)}...`);
            tracker.onInboundStage('AI_PERSONA_START', maskPhone(phone));
            const aiResponse = await generateReply(userId, aiSystemPrompt, recentHistory, contactName, phone);
            await safeReply(client, phone, aiResponse, msg, userId);
            await logMessage(userId, { phone, contactName, direction: 'outgoing', body: aiResponse });
            chatbotMetrics.processedSuccess++;
            chatbotMetrics.deliveredSuccess++;
            const latency = Date.now() - startedAt;
            chatbotMetrics.totalLatencyMs += latency;
            chatbotMetrics.avgLatencyMs = Math.round(chatbotMetrics.totalLatencyMs / chatbotMetrics.processedSuccess);
            console.log(`[STAGE:AI_PERSONA_SENT] ✅ [user ${userId}] Auto-reply sent to ${maskPhone(phone)} via AI persona (${latency}ms).`);
            tracker.onInboundStage('AI_PERSONA_SENT', `${maskPhone(phone)} (${latency}ms)`);
            return { replied: true, rule: 'ai_persona', response: aiResponse };
        } catch (aiErr) {
            chatbotMetrics.aiFailed++;
            chatbotMetrics.fallbackUsed++;
            const errCode = aiErr?.code || 'AI_ERROR';
            console.warn(`[STAGE:AI_PERSONA_FAILED] ⚠️ [user ${userId}] AI Persona Mode failed (${errCode}, falling back to rules/default reply):`, aiErr.message?.split('\n')[0]);
            tracker.onInboundStage('AI_PERSONA_FAILED', `${errCode}: ${aiErr.message?.split('\n')[0] || 'unknown'}`);
        }
    }

    // ── 2. STATIC AWAY MODE ───────
    const awayMode = await getSetting(userId, 'away_mode');
    if (awayMode === 'true') {
        const awayMessage = await getSetting(userId, 'away_message');
        if (awayMessage) {
            console.log(`[STAGE:AWAY_MODE_SENT] [user ${userId}] Sending away message to ${maskPhone(phone)}`);
            tracker.onInboundStage('AWAY_MODE_SENT', maskPhone(phone));
            await safeReply(client, phone, awayMessage, msg, userId);
            await logMessage(userId, { phone, contactName, direction: 'outgoing', body: awayMessage });
            return { replied: true, rule: 'away_mode', response: awayMessage };
        }
    }

    // ── 3. KEYWORD RULES ──
    const text = messageText.trim().toLowerCase();
    const rules = await getChatbotRules(userId, true);

    for (const rule of rules) {
        if (!ruleMatches(rule, text)) continue;

        let response = rule.response_text;
        response = response.replace(/\{name\}/gi, contactName || 'there');
        response = response.replace(/\{phone\}/gi, phone);

        console.log(`[STAGE:RULE_MATCHED] [user ${userId}] Matched rule "${rule.trigger_keyword}" -> replying`);
        tracker.onInboundStage('RULE_MATCHED', `keyword="${rule.trigger_keyword}"`);
        await safeReply(client, phone, response, msg, userId);
        await logMessage(userId, { phone, contactName, direction: 'outgoing', body: response });
        await incrementRuleHitCount(userId, rule.id);

        return {
            replied: true,
            ruleId: rule.id,
            keyword: rule.trigger_keyword,
            matchType: rule.match_type,
            response
        };
    }

    // ── 4. AI Fallback (rules_first mode, nothing matched, AI not already attempted) ──
    if (aiEnabled === 'true' && !aiAttempted) {
        const aiSystemPrompt = await getSetting(userId, 'ai_system_prompt');
        const recentHistory = await getConversation(userId, phone, { limit: AI_CONTEXT_MESSAGES });

        try {
            console.log(`[STAGE:AI_FALLBACK_START] [user ${userId}] Calling Gemini fallback for ${maskPhone(phone)}...`);
            tracker.onInboundStage('AI_FALLBACK_START', maskPhone(phone));
            const aiResponse = await generateReply(userId, aiSystemPrompt, recentHistory, contactName, phone);
            await safeReply(client, phone, aiResponse, msg, userId);
            await logMessage(userId, { phone, contactName, direction: 'outgoing', body: aiResponse });
            console.log(`[STAGE:AI_FALLBACK_SENT] ✅ [user ${userId}] Reply sent to ${maskPhone(phone)} via AI fallback.`);
            tracker.onInboundStage('AI_FALLBACK_SENT', maskPhone(phone));
            return { replied: true, rule: 'ai_fallback', response: aiResponse };
        } catch (aiErr) {
            console.warn(`[STAGE:AI_FALLBACK_FAILED] ⚠️ [user ${userId}] AI Fallback failed (falling back to default reply):`, aiErr.message?.split('\n')[0]);
            tracker.onInboundStage('AI_FALLBACK_FAILED', aiErr.message?.split('\n')[0]);
        }
    }

    // ── 4b. Conversational appointment intent fallback if AI is disabled or unavailable ──
    const isAppointmentIntent = /\b(appointment|schedule|meeting|slot|visit|booking|book)\b/i.test(cleanText);
    if (isAppointmentIntent) {
        try {
            const { getSettings: getAvailSettings, getAvailableSlots } = require('./availability');
            const availSettings = await getAvailSettings(userId);
            if (availSettings && availSettings.bookingEnabled) {
                const { slots } = await getAvailableSlots(userId, { daysAhead: 7, maxResults: 4 });
                if (slots && slots.length) {
                    const slotOptions = slots.map((s, idx) => `${idx + 1}. ${s.label}`).join('\n');
                    const reply = `We'd love to schedule an appointment with you! 📅 Here are our upcoming available slots:\n\n${slotOptions}\n\nPlease reply with your preferred slot number or time to confirm!`;
                    await safeReply(client, phone, reply, msg, userId);
                    await logMessage(userId, { phone, contactName, direction: 'outgoing', body: reply });
                    tracker.onInboundStage('APPOINTMENT_FALLBACK_SENT', maskPhone(phone));
                    return { replied: true, rule: 'appointment_slots_fallback', response: reply };
                }
            }
        } catch (apptErr) {
            console.warn('⚠️ Appointment intent fallback failed (non-fatal):', apptErr.message?.split('\n')[0]);
        }
    }

    // ── 5. Static Default Reply ──
    const defaultReply = await getSetting(userId, 'default_reply');
    if (defaultReply) {
        console.log(`[STAGE:DEFAULT_REPLY_SENT] [user ${userId}] Sending default reply to ${maskPhone(phone)}`);
        tracker.onInboundStage('DEFAULT_REPLY_SENT', maskPhone(phone));
        await safeReply(client, phone, defaultReply, msg, userId);
        await logMessage(userId, { phone, contactName, direction: 'outgoing', body: defaultReply });
        return { replied: true, rule: 'default', response: defaultReply };
    }

    console.log(`[STAGE:NO_MATCH] [user ${userId}] No rules or default reply matched for ${maskPhone(phone)}.`);
    tracker.onInboundStage('NO_MATCH', maskPhone(phone));
    return { replied: false, reason: 'no_match' };
}

/** Masks the middle of a phone number for logs. 919876543210 → 9198****3210 */
function maskPhone(phone) {
    const s = String(phone || '');
    if (s.length <= 8) return '***';
    return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

// ─── Test a message against rules without sending ───────────
async function testMessage(userId, messageText) {
    const aiEnabled = await getSetting(userId, 'ai_enabled');
    const aiMode = (await getSetting(userId, 'ai_mode')) || 'ai_first';

    if (aiEnabled === 'true' && aiMode === 'ai_first') {
        return {
            matched: true,
            ruleId: 'ai_persona',
            keyword: 'AI Persona Mode',
            matchType: 'dynamic_ai',
            response: 'Gemini AI will dynamically generate a natural, conversational response acting as you.'
        };
    }

    const text = String(messageText).trim().toLowerCase();
    const rules = await getChatbotRules(userId, true);

    // Same matcher as the live path — see ruleMatches.
    for (const rule of rules) {
        if (!ruleMatches(rule, text)) continue;
        return {
            matched: true,
            ruleId: rule.id,
            keyword: rule.trigger_keyword,
            matchType: rule.match_type,
            response: rule.response_text
        };
    }

    if (aiEnabled === 'true') {
        return {
            matched: false,
            willSendDefault: false,
            willSendAI: true,
            defaultReply: 'Gemini AI will generate a dynamic response based on your System Prompt.'
        };
    }

    const defaultReply = await getSetting(userId, 'default_reply');
    return {
        matched: false,
        willSendDefault: !!defaultReply,
        willSendAI: false,
        defaultReply: defaultReply || null
    };
}

// ─── Test helper — resets rate-limit state between test runs ─────────────
// Only exported for use in the test suite; not part of the production API.
function __resetRateLimits() {
    userRateLimits.clear();
    throttleReplySentAt.clear();
}

module.exports = {
    processMessage,
    handleIncomingMessage: processMessage,
    testMessage,
    ruleMatches,
    maskPhone,
    getChatbotMetrics,
    __resetRateLimits,
    cleanupExpiredRateLimits,
    stopChatbotCleanup,
    isRateLimited
};



