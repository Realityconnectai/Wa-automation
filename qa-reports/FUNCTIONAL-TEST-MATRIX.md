# Functional Test Matrix

## Status legend

- PASS: executed safely and passed.
- BLOCKED: needs isolated runtime, synthetic data, or a browser.
- STATIC: source-derived inventory only; not evidence of runtime behavior.

| ID range | Area | Controls / backend dependency | Required tests | Status |
|---|---|---|---|---|
| NAV-01–10 | SPA navigation | Sidebar `data-section`, dynamic loaders | click, keyboard, active state, mobile drawer | STATIC |
| DASH-01–12 | Dashboard | `/api/dashboard/stats`, charts | loading/error/data/nav cards | BLOCKED |
| LEAD-01–12 | AI Lead Scoring | `/api/leads*` | filters, analysis, export, error/retry | BLOCKED |
| CRM-01–18 | Sales Pipeline | `/api/crm/*` | create/edit/filter/assignment/concurrency | BLOCKED |
| VAULT-01–16 | Lead Vault | `/api/contacts*` | CRUD, import/export, pagination, opt-out | BLOCKED |
| BROADCAST-01–18 | WhatsApp Broadcasts | `/api/contacts/outreach*` | recipient validation, duplicate-submit, cancellation | BLOCKED |
| BOT-01–12 | Property Bot Rules | `/api/chatbot/rules*` | CRUD, test match, priority, validation | BLOCKED |
| VISIT-01–18 | Site Visits | `/api/appointments*` | slots, create/cancel, duplicate booking, reminders | BLOCKED |
| SET-01–18 | Settings / Property Inventory | `/api/settings`, `/api/products`, `/api/business/analyze` | validation, URL, persisted rendering, double-click | BLOCKED |
| INV-01–20 | Dedicated Properties | `/api/inventory/*` | projects, units, holds/bookings, assets | BLOCKED |
| AUTH-01–12 | Auth/session | `/api/auth/*` | bad credentials, logout/back, expiry, protected API | BLOCKED |
| SEC-01–11 | Defensive controls | auth/CORS/CSP/error handling | token/origin/error safe checks | PASS/PARTIAL |
| UI-01–10 | Phase 2 terminology | static frontend | labels, IDs, payload/API retention | PASS (10 new Jest tests) |
| INV-UI-01–21 | Inventory UI regression | frontend unit tests | hold/book/release, keyboard hooks | PASS (21 existing Jest tests) |
| OUT-UI-01–10 | Outreach UI regression | frontend unit tests | opt-out selection/polling | PASS (10 existing Jest tests) |

## Permissions inventory

- Public: landing, login, signup, health/readiness.
- Authenticated: dashboard, CRM, leads, contacts, settings, inventory, Site Visits, broadcasts.
- Manager/admin: agent create/delete/assign endpoints.
- Admin: `/admin` page and `/api/admin/*` routes.

No runtime permissions testing was performed.
