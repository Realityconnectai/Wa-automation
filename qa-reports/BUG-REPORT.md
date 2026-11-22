# Bug Report

## QA-001 — Inline style violates the CSP compliance rule

- Severity: Medium
- Affected page: Dashboard shell (`/app`)
- Environment: local source / Jest, 2026-11-21
- Reproduction:
  1. Run `npx jest tests/csp-inline-styles.test.js --runInBand`.
  2. Observe failure citing `public/index.html:22 -> style="display:none"`.
- Expected: No inline style attributes in public HTML/JS under nonce-only CSP.
- Actual: One inline style attribute remains.
- Evidence: CSP test output; source location above.
- Suspected root cause: the Demo Mode indicator is hidden with an inline style instead of CSS/semantic markup.
- Recommended fix: use `hidden` or a CSS class; retain a strict CSP without `'unsafe-inline'`.
- Retest: Not run; no production code changed in Phase 3.

## QA-002 — CORS HTTP test harness cannot bind a loopback listener

- Severity: Blocked / environment, not an application defect
- Affected test: `tests/cors.test.js`
- Reproduction: run the targeted security suite in this sandbox.
- Actual: five cases return `connect EACCES 127.0.0.1:<ephemeral-port>`.
- Expected: local HTTP listener is permitted.
- Evidence: targeted Jest run on 2026-11-21.
- Recommended action: rerun in a local/staging environment that permits loopback listeners. Classify the CORS implementation only after those HTTP assertions execute.
