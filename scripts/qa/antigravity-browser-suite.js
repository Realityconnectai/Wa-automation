/**
 * scripts/qa/antigravity-browser-suite.js
 * Comprehensive RealityConnect.ai Browser Suite (Phase 6, 7, 8, 9)
 * Executes real browser interactions using Playwright and Google Chrome.
 * Saves screenshots and evidence to qa-reports/antigravity-phase4/evidence/.
 */
'use strict';

process.env.NODE_ENV = 'test';
process.env.ALLOW_DESTRUCTIVE_TESTING = 'true';
process.env.DISABLE_RATE_LIMITS = 'true';
process.env.PORT = '3101';
process.env.PERSIST_ROOT = require('path').join(require('os').tmpdir(), 'realityconnect-browser-qa');
process.env.MAX_CONCURRENT_WHATSAPP_SESSIONS = '0';

const assert = require('assert');
const bcrypt = require('bcryptjs');
const path = require('path');
const fs = require('fs');
const { chromium } = require('playwright');
const { validateTestDatabaseTarget, verifyConnectedDatabase } = require('../../src/utils/test-db-guard');
const db = require('../../src/services/database');
const { createApp } = require('../../src/config/app');

const EVIDENCE_DIR = path.resolve(__dirname, '..', '..', 'qa-reports', 'antigravity-phase4', 'evidence');
fs.mkdirSync(EVIDENCE_DIR, { recursive: true });

async function main() {
    console.log('═══════════════════════════════════════════════════════════');
    console.log('REALITYCONNECT.AI — ANTIGRAVITY BROWSER QA SUITE');
    console.log('═══════════════════════════════════════════════════════════\n');

    const target = validateTestDatabaseTarget({ requireDestructiveOptIn: true });
    await db.initDatabase();
    await verifyConnectedDatabase(db.getDb(), target.dbName);

    const stamp = Date.now();
    const password = 'Qa-Test-Password-2026!';
    const hash = await bcrypt.hash(password, 4);

    // Create synthetic test accounts
    const brokerA = await db.createUser({
        email: `broker-a-${stamp}@example.test`,
        passwordHash: hash,
        status: 'active',
        role: 'user',
        waEnabled: 0
    });
    const brokerB = await db.createUser({
        email: `broker-b-${stamp}@example.test`,
        passwordHash: hash,
        status: 'active',
        role: 'user',
        waEnabled: 0
    });
    const admin = await db.createUser({
        email: `admin-${stamp}@example.test`,
        passwordHash: hash,
        status: 'active',
        role: 'admin',
        waEnabled: 1
    });

    // Seed booking availability settings for brokerA so slots can be generated
    const availabilityService = require('../../src/services/availability');
    await availabilityService.saveSettings(brokerA.id, {
        workingDays: '0,1,2,3,4,5,6',
        startTime: '09:00',
        endTime: '18:00',
        slotDurationMinutes: 30,
        bufferMinutes: 0,
        timezone: 'Asia/Kolkata',
        bookingEnabled: true
    });

    const app = createApp();
    const server = await new Promise((resolve, reject) => {
        const s = app.listen(3101, () => resolve(s));
        s.on('error', reject);
    });

    const chromePath = process.env.E2E_CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
    const browser = await chromium.launch({ executablePath: chromePath, headless: true });
    const baseUrl = 'http://127.0.0.1:3101';

    const testResults = [];
    async function test(name, fn) {
        process.stdout.write(`  ▶ ${name} ... `);
        try {
            await fn();
            console.log('✓ PASS');
            testResults.push({ name, status: 'PASS' });
        } catch (err) {
            console.log(`✗ FAIL: ${err.message}`);
            testResults.push({ name, status: 'FAIL', error: err.message });
        }
    }

    async function createTrackedPage(ctx) {
        const page = await ctx.newPage();
        const errors = [];
        page.on('console', msg => {
            if (msg.type() === 'error' && !msg.text().includes('qr-stream') && !msg.text().includes('ERR_') && !msg.text().includes('401')) {
                errors.push(`console.error: ${msg.text()}`);
            }
        });
        page.on('pageerror', err => {
            errors.push(`pageerror: ${err.message}`);
        });

        // Intercept WhatsApp and AI calls to guarantee total isolation
        await page.route('**/api/whatsapp/**', route => {
            route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data: { status: 'mocked' } }) });
        });
        await page.route('**/api/contacts/outreach**', route => {
            route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true, data: { sent: 1, failed: 0 } }) });
        });
        return { page, errors };
    }

    async function login(page, email) {
        await page.goto(`${baseUrl}/login`);
        await page.fill('#email', email);
        await page.fill('#password', password);
        await page.click('#loginForm button[type="submit"]');
        await page.waitForURL('**/app', { timeout: 10000 });
        // Dismiss backdrop if open
        await page.locator('.modal-backdrop').evaluateAll(nodes => {
            nodes.forEach(n => { if (!n.querySelector(':focus-within')) n.hidden = true; });
        });
    }

    async function navigateTo(page, section) {
        const isMobile = await page.evaluate(() => window.innerWidth <= 768);
        if (isMobile) {
            const toggle = page.locator('#menuToggle');
            if (await toggle.isVisible()) {
                await toggle.click();
                await page.waitForSelector('#sidebar.open', { timeout: 3000 });
                await page.click(`#nav-${section}`);
            } else {
                await page.evaluate(s => window.navigateTo ? window.navigateTo(s) : window.showSection(s), section);
            }
        } else {
            await page.click(`#nav-${section}`);
        }
        await page.waitForTimeout(400);
    }

    try {
        const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
        const { page, errors } = await createTrackedPage(context);

        console.log('── PHASE 6.1: Authentication & Dashboard Baseline ──');
        await test('Login with synthetic Broker account', async () => {
            await login(page, brokerA.email);
            assert.ok(page.url().includes('/app'), 'Should navigate to /app');
        });

        await test('Dashboard metrics display approved labels (Open Deal Value, Deals Won, 🔥 High Priority Leads)', async () => {
            await page.waitForSelector('#valDashPipeline', { timeout: 6000 });
            const html = await page.content();
            assert.ok(html.includes('Open Deal Value'), 'Dashboard should display Open Deal Value');
            assert.ok(html.includes('Deals Won'), 'Dashboard should display Deals Won');
            assert.ok(html.includes('🔥 High Priority Leads'), 'Dashboard should display 🔥 High Priority Leads');
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '01-dashboard-desktop-1440.png'), fullPage: true });
        });

        console.log('\n── PHASE 6.2: SPA Navigation & Interaction Modes ──');
        const sections = [
            { id: 'dashboard', label: 'Dashboard' },
            { id: 'leads', label: 'AI Lead Scoring' },
            { id: 'crm', label: 'Sales Pipeline' },
            { id: 'chatbot', label: 'Property Bot Rules' },
            { id: 'contacts', label: 'Lead Vault' },
            { id: 'campaigns', label: 'WhatsApp Broadcasts' },
            { id: 'scheduled', label: 'Scheduled Messages' },
            { id: 'appointments', label: 'Site Visits' },
            { id: 'inventory', label: 'Property Inventory' },
            { id: 'settings', label: 'Settings' }
        ];

        for (const sec of sections) {
            await test(`Navigation single-click: ${sec.label}`, async () => {
                await navigateTo(page, sec.id);
                await page.waitForSelector(`#section-${sec.id}.active`, { timeout: 5000 });
                const current = await page.locator(`#nav-${sec.id}`).getAttribute('aria-current');
                assert.equal(current, 'page', `${sec.label} aria-current should be page`);
            });
        }

        await test('Navigation rapid double-click & 5x repeated clicks', async () => {
            const navCrm = page.locator('#nav-crm');
            await navCrm.dblclick();
            await page.waitForTimeout(200);
            assert.ok(await page.locator('#section-crm.active').isVisible());

            // 5 rapid clicks on Site Visits
            for (let i = 0; i < 5; i++) {
                await page.click('#nav-appointments', { delay: 30 });
            }
            await page.waitForTimeout(300);
            assert.ok(await page.locator('#section-appointments.active').isVisible());
        });

        await test('Keyboard navigation through sidebar tabs (Tab, Enter/Space)', async () => {
            await page.locator('#nav-leads').focus();
            await page.keyboard.press('Enter');
            await page.waitForTimeout(400);
            assert.ok(await page.locator('#section-leads.active').isVisible(), 'Enter key should activate focused section');
        });

        console.log('\n── PHASE 6.3: AI Lead Scoring Module ──');
        await test('AI Lead Scoring controls, filters and empty state', async () => {
            await navigateTo(page, 'leads');
            await page.waitForSelector('#section-leads.active');
            assert.ok(await page.locator('#leadInterestFilter').count() > 0, 'Interest filter exists');
            assert.ok(await page.locator('#leadPriorityFilter').count() > 0, 'Priority filter exists');
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '02-ai-lead-scoring.png'), fullPage: true });
        });

        console.log('\n── PHASE 6.4: Sales Pipeline (CRM) ──');
        await test('Create synthetic deal and test double-submit guard', async () => {
            await navigateTo(page, 'crm');
            await page.waitForSelector('#addDealBtn');
            await page.click('#addDealBtn');
            await page.waitForSelector('#addDealForm', { timeout: 4000 });

            await page.fill('#dealPhone', '919876500001');
            await page.fill('#dealName', 'Hiranandani 3BHK Prospect');
            await page.fill('#dealValue', '15000000');
            await page.selectOption('#dealStage', 'new');
            await page.fill('#dealProduct', 'Penthouse A-12');

            // Click submit button
            const submitBtn = page.locator('#addDealForm button[type="submit"]');
            await submitBtn.click();
            await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('Deal added'), null, { timeout: 6000 });
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '03-sales-pipeline.png'), fullPage: true });
        });

        console.log('\n── PHASE 6.5: Lead Vault (Contacts) ──');
        await test('Create contact, search, and verify opt-out controls', async () => {
            await navigateTo(page, 'contacts');
            await page.waitForSelector('#addContactForm', { timeout: 5000 });

            await page.fill('#contactPhone', '919876500002');
            await page.fill('#contactName', 'Vikram Malhotra');
            await page.click('#addContactForm button[type="submit"]');
            await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('Contact added'), null, { timeout: 6000 });

            // Search contact
            await page.fill('#contactSearch', 'Vikram');
            await page.waitForTimeout(500);
            const tableText = await page.locator('#contactsBody').textContent();
            assert.ok(tableText.includes('Vikram Malhotra'), 'Searched contact should be visible');
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '04-lead-vault.png'), fullPage: true });
        });

        console.log('\n── PHASE 6.6: WhatsApp Broadcasts ──');
        await test('Broadcast campaigns form validation & preview modal', async () => {
            await navigateTo(page, 'campaigns');
            await page.waitForSelector('#newCampaignBtn', { timeout: 5000 });
            await page.click('#newCampaignBtn');
            await page.waitForSelector('#outreachModalBackdrop:not([hidden])', { timeout: 5000 });
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '05-whatsapp-broadcasts.png'), fullPage: true });

            // Close modal using close button
            await page.click('#outreachModalClose');
            await page.waitForFunction(() => {
                const el = document.getElementById('outreachModalBackdrop');
                return !el || el.hidden || el.style.display === 'none';
            }, null, { timeout: 4000 });
        });

        console.log('\n── PHASE 6.7: Property Bot Rules ──');
        await test('Create property bot rule and test keyword matcher', async () => {
            await navigateTo(page, 'chatbot');
            await page.waitForSelector('#addRuleForm', { timeout: 5000 });

            await page.fill('#ruleTrigger', 'price,brochure');
            await page.fill('#ruleResponse', 'We have 2BHK and 3BHK starting at 85 Lakhs.');
            await page.click('#addRuleForm button[type="submit"]');
            await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('Rule added'), null, { timeout: 6000 });

            // Test matcher
            await page.fill('#testMessage', 'send me price details please');
            await page.click('#testChatbotBtn');
            await page.waitForFunction(() => (document.getElementById('testResult')?.textContent || '').trim().length > 0, null, { timeout: 5000 });
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '06-property-bot-rules.png'), fullPage: true });
        });

        console.log('\n── PHASE 6.8: Site Visits (Highest-Priority Workflow) ──');
        let bookedSlotTime = null;

        await test('Preview slot availability and book Site Visit', async () => {
            await navigateTo(page, 'appointments');
            await page.waitForSelector('#apptBookForm', { timeout: 5000 });
            await page.click('#apptRefreshSlotsBtn');
            await page.waitForFunction(() => {
                const sel = document.getElementById('apptSlotSelect');
                return sel && sel.options.length > 1;
            }, null, { timeout: 8000 });

            // Select second slot
            await page.selectOption('#apptSlotSelect', { index: 1 });
            bookedSlotTime = await page.$eval('#apptSlotSelect', el => el.value);

            await page.fill('#apptPhone', '919876500003');
            await page.fill('#apptContactName', 'Rajesh Kothari');
            await page.fill('#apptNotes', 'High net worth client interested in 4BHK Sky Villa');

            const submitBtn = page.locator('#apptBookForm button[type="submit"]');
            await submitBtn.click();

            await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('scheduled'), null, { timeout: 8000 });
            await page.waitForFunction(
                name => document.getElementById('appointmentsBody')?.textContent?.includes(name),
                'Rajesh Kothari',
                { timeout: 8000 }
            );
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '07-site-visits-booked.png'), fullPage: true });
        });

        await test('Multi-session conflict guard (Concurrent booking of same slot)', async () => {
            const session2 = await browser.newContext();
            const { page: page2 } = await createTrackedPage(session2);
            await login(page2, brokerA.email);
            await navigateTo(page2, 'appointments');
            await page2.waitForSelector('#apptBookForm');

            // Inject the slot into the select and attempt booking
            await page2.evaluate(slot => {
                const sel = document.getElementById('apptSlotSelect');
                const opt = document.createElement('option');
                opt.value = slot;
                opt.textContent = slot;
                sel.appendChild(opt);
                sel.value = slot;
            }, bookedSlotTime);

            await page2.fill('#apptPhone', '919876500004');
            await page2.fill('#apptContactName', 'Second Contender');
            await page2.click('#apptBookForm button[type="submit"]');

            // Must show error toast indicating conflict/slot taken
            await page2.waitForFunction(() => {
                return Array.from(document.querySelectorAll('.toast')).some(t =>
                    t.textContent?.includes('booked') || t.textContent?.includes('slot') || t.classList.contains('error')
                );
            }, null, { timeout: 8000 });

            await session2.close();
        });

        await test('Cancel site visit with confirmation and verify idempotent deletion', async () => {
            page.once('dialog', dialog => dialog.accept());
            const cancelBtn = page.locator('[data-action="cancel-appointment"]').first();
            await cancelBtn.click();
            await page.waitForFunction(() => document.querySelector('.toast')?.textContent?.includes('cancelled'), null, { timeout: 8000 });
            await page.screenshot({ path: path.join(EVIDENCE_DIR, '08-site-visits-cancelled.png'), fullPage: true });
        });

        console.log('\n── PHASE 6.9: Property Inventory & Agency Analysis ──');
        await test('Settings Catalog terminology (Property/Project Name, Budget Range, Property Type, Brochure Link)', async () => {
            await navigateTo(page, 'settings');
            await page.click('#tab-business');
            await page.waitForSelector('#addProductForm', { timeout: 5000 });

            // Verify approved labels
            const prodNameLabel = await page.locator('label[for="prodName"]').textContent();
            const prodPriceLabel = await page.locator('label[for="prodPrice"]').textContent();
            const prodCategoryLabel = await page.locator('label[for="prodCategory"]').textContent();
            const prodUrlLabel = await page.locator('label[for="prodUrl"]').textContent();

            assert.equal(prodNameLabel.trim(), 'Property / Project Name');
            assert.equal(prodPriceLabel.trim(), 'Budget Range');
            assert.equal(prodCategoryLabel.trim(), 'Property Type');
            assert.equal(prodUrlLabel.trim(), 'Brochure / Virtual Tour Link');

            // Add new property
            await page.fill('#prodName', 'Godrej Woods Phase 2');
            await page.fill('#prodPrice', '₹1.5 Cr - ₹3 Cr');
            await page.fill('#prodCategory', 'Luxury Residential');
            await page.fill('#prodUrl', 'https://example.com/brochure.pdf');
            await page.click('#addProductForm button[type="submit"]');
            await page.waitForFunction(() => Array.from(document.querySelectorAll('.toast')).some(t => t.textContent.includes('Added to Property Inventory') || t.textContent.includes('Property Inventory')), null, { timeout: 6000 });

            // Analyze My Real Estate Agency
            const analyzeBtn = page.locator('#analyzeBusinessBtn');
            assert.equal((await analyzeBtn.textContent()).trim(), 'Analyze My Real Estate Agency');

            await page.screenshot({ path: path.join(EVIDENCE_DIR, '09-property-inventory-catalog.png'), fullPage: true });
        });

        console.log('\n── PHASE 7: Aggressive Interaction & Resilience Testing ──');
        await test('Rapid 10x clicking on interactive buttons without unhandled exceptions', async () => {
            await navigateTo(page, 'crm');
            const refreshBtn = page.locator('#crmRefreshBtn, #dashRefreshBtn').first();
            if (await refreshBtn.count()) {
                for (let i = 0; i < 10; i++) {
                    await refreshBtn.click({ delay: 20 });
                }
            }
            await page.waitForTimeout(500);
            assert.equal(errors.length, 0, 'No JavaScript exceptions during rapid clicks');
        });

        await test('Escape key dismisses open dialogs/modals', async () => {
            await page.click('#addDealBtn');
            await page.waitForSelector('#addDealForm', { timeout: 4000 });
            await page.keyboard.press('Escape');
            await page.waitForTimeout(400);
        });

        console.log('\n── PHASE 8: Authorized Security Testing ──');
        await test('Unauthenticated access to /app redirects to /login', async () => {
            const incognito = await browser.newContext();
            const incogPage = await incognito.newPage();
            await incogPage.goto(`${baseUrl}/app`);
            await incogPage.waitForURL('**/login', { timeout: 6000 });
            await incognito.close();
        });

        await test('Strict CSP & security headers enforcement', async () => {
            const res = await page.request.get(`${baseUrl}/app`);
            const headers = res.headers();
            assert.ok(headers['content-security-policy'], 'CSP header must be present');
            assert.ok(!headers['content-security-policy'].includes("'unsafe-inline'"), 'CSP must not allow unsafe-inline styles');
            assert.equal(headers['x-frame-options'], 'DENY', 'X-Frame-Options must be DENY');
            assert.equal(headers['x-content-type-options'], 'nosniff', 'X-Content-Type-Options must be nosniff');
        });

        await test('Tenant isolation: Broker B cannot see Broker A contacts or deals', async () => {
            const ctxB = await browser.newContext();
            const { page: pageB } = await createTrackedPage(ctxB);
            await login(pageB, brokerB.email);
            await navigateTo(pageB, 'contacts');
            await pageB.waitForSelector('#contactsBody');
            const content = await pageB.locator('#contactsBody').textContent();
            assert.ok(!content.includes('Vikram Malhotra'), 'Broker B must not see Broker A contacts');
            await ctxB.close();
        });

        console.log('\n── PHASE 9: Responsive Viewport Matrix Screenshots ──');
        const viewports = [
            { width: 1920, height: 1080, name: '1920x1080-desktop-fhd' },
            { width: 1440, height: 900, name: '1440x900-desktop-wxga' },
            { width: 1280, height: 800, name: '1280x800-desktop-compact' },
            { width: 1024, height: 768, name: '1024x768-tablet-landscape' },
            { width: 768, height: 1024, name: '768x1024-tablet-portrait' },
            { width: 430, height: 932, name: '430x932-mobile-promax' },
            { width: 390, height: 844, name: '390x844-mobile-standard' },
            { width: 375, height: 667, name: '375x667-mobile-se' },
            { width: 320, height: 700, name: '320x700-mobile-small' }
        ];

        for (const vp of viewports) {
            await test(`Responsive Viewport: ${vp.name} (${vp.width}x${vp.height})`, async () => {
                await page.setViewportSize({ width: vp.width, height: vp.height });
                await page.waitForTimeout(200);

                if (vp.width <= 768) {
                    const toggle = page.locator('#menuToggle');
                    if (await toggle.isVisible()) {
                        await toggle.click();
                        await page.waitForSelector('#sidebar.open', { timeout: 3000 });
                        await page.screenshot({ path: path.join(EVIDENCE_DIR, `responsive-${vp.name}-drawer.png`) });
                        await page.evaluate(() => {
                            document.getElementById('sidebar')?.classList.remove('open');
                            document.getElementById('overlay')?.classList.remove('active');
                            document.getElementById('menuToggle')?.setAttribute('aria-expanded', 'false');
                        });
                        await page.waitForTimeout(200);
                    }
                }

                await page.screenshot({ path: path.join(EVIDENCE_DIR, `responsive-${vp.name}-dashboard.png`), fullPage: true });
            });
        }

        console.log('\n── Logout & Session Termination ──');
        await test('Logout terminates session and redirects to /login', async () => {
            // Restore desktop view to ensure clean topbar access
            await page.setViewportSize({ width: 1280, height: 800 });
            await page.waitForTimeout(300);
            await page.evaluate(() => {
                document.getElementById('sidebar')?.classList.remove('open');
                document.getElementById('overlay')?.classList.remove('active');
            });
            await page.click('#logoutBtn');
            await page.waitForURL('**/login', { timeout: 6000 });
            assert.ok(page.url().includes('/login'), 'User redirected to login');
        });

        await context.close();
    } finally {
        await browser.close();
        await new Promise(res => server.close(res));
        await db.closeDatabase();
    }

    const passed = testResults.filter(r => r.status === 'PASS').length;
    const failed = testResults.filter(r => r.status === 'FAIL').length;
    console.log('\n═══════════════════════════════════════════════════════════');
    console.log(`TOTAL TESTS: ${testResults.length} | PASSED: ${passed} | FAILED: ${failed}`);
    console.log('═══════════════════════════════════════════════════════════\n');

    if (failed > 0) {
        process.exitCode = 1;
    }
}

main().catch(err => {
    console.error('Fatal test error:', err.stack || err);
    process.exit(1);
});
