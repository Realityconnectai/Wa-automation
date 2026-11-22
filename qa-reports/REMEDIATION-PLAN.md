# Remediation Plan

## Priority 1 — before release validation

1. Fix **QA-001** by removing the inline `style="display:none"` in `public/index.html` through semantic `hidden` state or CSS. Add/retain the CSP regression test and rerun it.
2. Provision an isolated environment: a disposable database, synthetic accounts for two brokers and one admin, mocked/disabled WhatsApp and calendar integrations, and a test-only browser origin.

## Priority 2 — security/runtime verification

1. Rerun `tests/cors.test.js` where loopback listeners are allowed.
2. Execute tenant-isolation, authentication, validation, appointment-concurrency, inventory, and campaign tests only against the disposable database.
3. Confirm the intended localhost CORS policy and, if ports should be restricted, add a regression test for non-allowlisted localhost ports.

## Priority 3 — end-to-end QA

1. Run Chromium, Firefox, and WebKit at the prescribed viewport matrix.
2. Capture console/network traces while testing all SPA sections.
3. Test Site Visits first: duplicate submit, two-session slot race, cancellation, refresh during save, offline/timeout, and keyboard/mobile use.
4. Test outbound features with mocks only; never use real recipients.

## Exit criteria

- QA-001 fixed and CSP test passes.
- CORS HTTP tests execute successfully in an authorized environment.
- Tenant, authorization, concurrency, and Site Visit tests pass against synthetic data.
- Browser accessibility/responsive evidence is captured.
- No critical/high findings remain open.
