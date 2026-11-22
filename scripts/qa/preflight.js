'use strict';

const path = require('path');
const { validateTestDatabaseTarget, sanitizeDatabaseUrl } = require('../../src/utils/test-db-guard');

const prohibited = [
    'BOOTSTRAP_ADMIN_EMAIL',
    'GOOGLE_CALENDAR_CLIENT_ID',
    'GOOGLE_CALENDAR_CLIENT_SECRET',
    'GOOGLE_CALENDAR_REDIRECT_URI',
    'GEMINI_API_KEY'
].filter(key => process.env[key]);

if (process.env.NODE_ENV !== 'test') {
    throw new Error('QA preflight requires NODE_ENV=test.');
}
if (prohibited.length) {
    throw new Error(`QA preflight refuses external/production configuration: ${prohibited.join(', ')}.`);
}
if (Number(process.env.MAX_CONCURRENT_WHATSAPP_SESSIONS || 0) !== 0) {
    throw new Error('QA preflight requires MAX_CONCURRENT_WHATSAPP_SESSIONS=0.');
}

const target = validateTestDatabaseTarget({ requireDestructiveOptIn: true });
const persistRoot = path.resolve(process.env.PERSIST_ROOT || '');
if (!persistRoot || persistRoot === path.parse(persistRoot).root) {
    throw new Error('QA preflight requires a specific, non-root PERSIST_ROOT.');
}

console.log('QA preflight passed');
console.log(`Database target: ${target.sanitizedTarget}`);
console.log(`Persistence root: ${persistRoot}`);
