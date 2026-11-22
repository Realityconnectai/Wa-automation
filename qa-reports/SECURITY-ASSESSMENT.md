# Security Assessment

## Scope and limitations

Static code review and safe Jest checks were performed locally. No intrusive testing, credential attacks, production-origin requests, external integrations, data exfiltration, or mutation calls were performed.

## Verified controls (static or test-backed)

| Control | Evidence |
|---|---|
| Auth protection for API groups | `src/config/app.js:218-241` mounts `requireAuth`; admin routes use `requireAdmin` |
| Tenant-scoped data patterns | Route handlers pass `req.user.id`; existing tenant-isolation tests are present but not safely run against an unverified DB |
| Cookie protections | `src/config/auth.js:318-342` sets `HttpOnly`, `SameSite=Lax`, and `Secure` in production mode |
| Origin control | `src/config/app.js:95-103`, `src/config/cors.js` reject unapproved browser origins |
| Browser headers | `src/config/app.js:122-139` sets CSP, `X-Frame-Options: DENY`, `nosniff`, referrer and opener policies |
| API response caching | `src/config/app.js:151-158` sets no-store/private headers for APIs |
| Input validation | `src/utils/validate.js`; routes use required strings, IDs, enums, size limits, and URL validation |
| Error redaction | `src/utils/errors.js` redacts key/token-like values and hides unexpected 500 details |
| Session integrity | `tests/security-audit-verification.test.js` passed its non-network cases: token integrity, role resolution, revocation, and origin-spoof checks |

## Confirmed issue

### QA-001 — Inline style conflicts with nonce-only CSP

- Severity: Medium
- Evidence: `tests/csp-inline-styles.test.js` fails on `public/index.html:22 -> style="display:none"`.
- Impact: A nonce-based CSP does not authorize style attributes. The hidden Demo Mode indicator can be rendered without its intended inline hiding in CSP-enforcing browsers.
- Root cause: Inline style attribute in static markup.
- Recommended remediation: replace the inline declaration with an existing or narrowly scoped CSS class/`hidden` attribute, then rerun the CSP test. Do not add `'unsafe-inline'` to CSP.
- Retest: Not performed; no production-code change was made in this QA phase.

## Risks requiring investigation

### SEC-RISK-001 — localhost origin policy is broader than the explicit port list

`src/config/cors.js:48` accepts any `localhost` or `127.0.0.1` origin after URL parsing, even though the explicit list names ports 3000 and 5000. This is not a confirmed exploit. Product/security owners should decide whether local development needs all ports or only an explicit allowlist, then add an HTTP integration test in a runnable test environment.

## Not performed

Live authentication/session expiry; CSRF browser behavior; object-level tenant attacks; upload handling; actual error-response headers; timing/rate-limit tests; and external integration boundaries were blocked by the missing isolated environment.
