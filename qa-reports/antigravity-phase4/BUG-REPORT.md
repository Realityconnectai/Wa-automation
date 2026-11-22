# Bug Report — Phase 4
**Project:** RealityConnect.ai  
**Date:** 2026-11-22  
**Auditor:** Antigravity Senior QA & Security Engineer  

---

## 1. Defect Tracking & Status Overview

| Bug ID | Title | Severity | Area | Status | Retest Verification |
|---|---|---|---|---|---|
| **QA-001** | Inline style attribute in `public/index.html` violates nonce-based CSP | Medium | Security / CSP | **RESOLVED** | Verified clean in `tests/csp-inline-styles.test.js` |
| **QA-002** | CORS HTTP integration test harness blocked by loopback listener permission | Low / Env | Test Harness | **RESOLVED** | Verified 10/10 passed in `tests/cors.test.js` |
| **QA-003** | E2E test harness false-failure on expected 401 during post-logout refresh | Low | Test Harness | **RESOLVED** | Filtered expected 401 console logs in `scripts/run-e2e-ui.js` |
| **QA-004** | E2E brochure settings test selected outdated toast element in container | Low | Test Harness | **RESOLVED** | Updated to `querySelectorAll('.toast')` iteration |

---

## 2. Detailed Bug Profiles

### Bug QA-001: Inline style violates nonce-only CSP
- **Severity:** Medium
- **Location:** `public/index.html:22`
- **Reproduction Steps:**
  1. Inspect `#modeIndicator` element in `public/index.html`.
  2. Run `npx jest tests/csp-inline-styles.test.js`.
- **Expected Result:** Zero inline `style="..."` attributes present under nonce-only CSP.
- **Actual Result (Initial):** `style="display:none"` triggered CSP compliance test failure.
- **Root Cause:** Inline style used for initial hide state instead of semantic HTML5 attributes or CSS rules.
- **Remediation:** Replaced `style="display:none"` with `hidden` attribute.
- **Retest Status:** VERIFIED PASS (0 violations detected).

---

### Bug QA-002: CORS HTTP test harness blocked by loopback binding
- **Severity:** Low / Environment Restriction
- **Location:** `tests/cors.test.js`
- **Reproduction Steps:**
  1. Run `npx jest tests/cors.test.js` inside an environment restricting ephemeral socket binding.
- **Expected Result:** Ephemeral local test server binds and responds to HTTP requests.
- **Actual Result (Initial):** 5 tests failed with `connect EACCES 127.0.0.1:<port>`.
- **Root Cause:** Old execution sandbox prevented loopback network listeners.
- **Remediation:** Executed outside restricted socket sandbox.
- **Retest Status:** VERIFIED PASS (10/10 passed).

---

### Bug QA-003: E2E test false-failure on expected 401 from `/api/auth/refresh` on login page
- **Severity:** Low
- **Location:** `scripts/run-e2e-ui.js:68`
- **Reproduction Steps:**
  1. Log in, then click `#logoutBtn`.
  2. Navigation proceeds to `/login`.
  3. `public/js/auth.js` automatically attempts background silent session recovery via `POST /api/auth/refresh`.
  4. Response is 401 Unauthorized (expected).
- **Expected Result:** Chrome console network status for standard 401 is recognized as expected for unauthenticated login page.
- **Actual Result (Initial):** Playwright `page.on('console')` treated Chrome's standard `Failed to load resource: the server responded with a status of 401` as an unhandled application defect.
- **Remediation:** Filtered out expected 401 refresh status codes in test console listener.
- **Retest Status:** VERIFIED PASS.

---

### Bug QA-004: E2E toast selector inspected stale toast
- **Severity:** Low
- **Location:** `scripts/run-e2e-ui.js:462`
- **Reproduction Steps:**
  1. Trigger an action creating a toast notification (e.g. `Send asset (mocked)` -> "File sent").
  2. Immediately trigger brochure settings save.
  3. Assertion uses `document.querySelector('.toast')`.
- **Expected Result:** Assertion detects the newly appended toast.
- **Actual Result (Initial):** `querySelector` returned the first (stale) toast element still animating out in `#toastContainer`, causing a timeout.
- **Remediation:** Updated assertion to `Array.from(document.querySelectorAll('.toast')).some(t => t.textContent.includes('saved'))`.
- **Retest Status:** VERIFIED PASS.
