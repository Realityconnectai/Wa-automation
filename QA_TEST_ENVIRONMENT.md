# Isolated QA environment

This setup is designed for disposable data only. It never reads `.env`, rejects external credentials in preflight, requires a disposable database name, and blocks real WhatsApp client startup in test mode.

## Prerequisites

- Docker Desktop with the Compose plugin.
- Node.js 20+ and project dependencies already installed.
- A locally installed Chromium/Chrome path set through `E2E_CHROME_PATH` when the default path is unavailable.

## Setup

```powershell
Copy-Item .env.qa.example .env.qa
docker compose -f docker-compose.qa.yml --env-file .env.qa up -d qa-postgres
```

Load `.env.qa` into the current PowerShell session without using `.env`, then run:

```powershell
Get-Content .env.qa | ForEach-Object {
  if ($_ -match '^(?<key>[A-Z0-9_]+)=(?<value>.*)$') {
    Set-Item -Path "Env:$($Matches.key)" -Value $Matches.value
  }
}
npm run qa:preflight
npm run test:db
npm run qa:e2e
```

`qa:e2e` starts the Express app in-process on `127.0.0.1:3101`; it does not use `server.js`, so it does not start the scheduler or calendar sync. The test DB guard verifies `current_database()` before destructive cleanup. The E2E harness creates synthetic accounts only and intercepts WhatsApp connect/disconnect and media-send HTTP calls.

## Adversarial suite

Run the focused database-backed cases with bounded Jest execution after preflight:

```powershell
npm run test:db -- tests/appointment-concurrency.test.js tests/appointment-cancel.test.js tests/tenant-isolation.test.js tests/auth-revocation.test.js --runInBand
```

These cover duplicate/double submission behavior, concurrent site-visit booking, cross-tenant access, invalid input paths, and session revocation. The UI harness adds a synthetic admin plus two synthetic brokers, checks the required navigation flow and logout, records screenshots, and fails on unexpected browser console errors or failed network requests. Browser-specific runs should be repeated for Chromium, Firefox, and WebKit when their engines are installed. Network-interruption and keyboard-accessibility browser scenarios remain queued until the disposable database and browsers are available; they are not represented as passed by this setup.

## Safety guarantees and limits

- The database must match the disposable `wa_test` pattern and requires `ALLOW_DESTRUCTIVE_TESTING=true`.
- `.env.qa` deliberately has blank Gemini and Google Calendar credentials.
- Preflight refuses production bootstrap, calendar, or AI credentials and requires WhatsApp session capacity to be zero.
- The real WhatsApp client independently refuses initialization in `NODE_ENV=test` unless an in-memory test mock is explicitly supplied.
- No email integration is configured in this application; none is enabled by the QA environment.

## CORS note

The production CORS helper currently permits `localhost` and `127.0.0.1` at any port after checking its explicit origin list. This setup uses the explicit test origin `http://127.0.0.1:3101`. The unrestricted localhost-port behavior was preserved because it is existing application behavior; it is not annotated in source as a security requirement, so its long-term intent should be confirmed by the application owner rather than broadened further.

## Reset and cleanup

```powershell
docker compose -f docker-compose.qa.yml --env-file .env.qa down -v
Remove-Item -LiteralPath .\test-suite-output\qa-runtime -Recurse -Force -ErrorAction SilentlyContinue
```

Run cleanup only after confirming that the compose command is using `docker-compose.qa.yml`. It removes the QA-only volume, not application production data.

## Browser coverage

`playwright.config.js` defines Chromium, Firefox, and WebKit projects with trace/screenshot/video retention on failure. Run individual projects only after the disposable database and local browser prerequisites are ready.
