'use strict';

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(root, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(root, 'public', 'js', 'app.js'), 'utf8');

describe('RealityConnect real-estate terminology', () => {
    test.each([
        ['leads', 'AI Lead Scoring'],
        ['crm', 'Sales Pipeline'],
        ['chatbot', 'Property Bot Rules'],
        ['contacts', 'Lead Vault'],
        ['campaigns', 'WhatsApp Broadcasts'],
        ['appointments', 'Site Visits']
    ])('keeps the %s section identifier while showing %s', (section, label) => {
        expect(html).toContain(`data-section="${section}"`);
        expect(html).toContain(`>${label}</span>`);
    });

    test('uses accurate approved dashboard labels without changing metric IDs', () => {
        expect(html).toContain('id="valDashPipeline"');
        expect(html).toContain('>Open Deal Value</span>');
        expect(html).toContain('id="valDashWon"');
        expect(html).toContain('>Deals Won</span>');
        expect(html).toContain('🔥 High Priority Leads');
    });

    test('keeps the catalog form bindings while presenting property terminology', () => {
        expect(html).toContain('for="prodName">Property / Project Name</label>');
        expect(html).toContain('id="prodName"');
        expect(html).toContain('for="prodPrice">Budget Range</label>');
        expect(html).toContain('id="prodPrice"');
        expect(html).toContain('for="prodCategory">Property Type</label>');
        expect(html).toContain('id="prodCategory"');
        expect(html).toContain('for="prodUrl">Brochure / Virtual Tour Link</label>');
        expect(html).toContain('id="prodUrl"');
    });

    test('uses Site Visit wording while preserving appointment selectors and API paths', () => {
        expect(html).toContain('id="section-appointments"');
        expect(html).toContain('Schedule a Site Visit');
        expect(html).toContain('aria-label="Site visits list"');
        expect(app).toContain("api('/api/appointments'");
        expect(app).toContain('data-action="cancel-appointment"');
        expect(app).toContain('Cancel this site visit?');
    });

    test('restores the approved agency-analysis label after the request completes', () => {
        expect(html).toContain('Analyze My Real Estate Agency');
        expect(app).toContain('Analyze My Real Estate Agency');
        expect(app).toContain("api('/api/business/analyze', { method: 'POST' })");
    });
});
