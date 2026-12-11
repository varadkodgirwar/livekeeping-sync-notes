# livekeeping-sync-notes

Sister repo of `livekeeping-auto-resolve`. Same detection logic, but instead of
**resolving** a "Data Syncing Requests" ticket it only **adds a note** to the case
once the company's Tally sync has completed after the ticket was raised.
The ticket stays open. **Runs in dry-run mode by default.**

## Note written on the case

```
now syncing working for "<company name>" and company id "<company id>" and last synced date "<last synced date>" and sync status flag completed
```

## How it works

1. Fetches In Progress tickets with Issue Category "Data Syncing Requests".
2. Skips any ticket that already has a `now syncing working for ...` note (one note per ticket, no hourly spam).
3. Reads `company name --- XYZ` from the ticket notes.
4. Gets the customer's `webAuthToken` through the Web View link (Playwright), calls `getCompanies`, matches the company.
5. If `syncStatus == "Completed"` and `lastSyncDate` is after the ticket's creation time, writes the note (or, in dry run, only logs it).

## Setup

Repo **Settings -> Secrets and variables -> Actions**: add `CRM_EMAIL`, `CRM_PASSWORD`, `WEBVIEW_CODE` (same values as livekeeping-auto-resolve).

## Running

- Manual: Actions -> "Add sync note to Data Syncing tickets" -> Run workflow (leave "Dry run" checked).
- Scheduled: hourly at :15, always dry run until `DRY_RUN` default in `.github/workflows/sync-note.yml` is changed to `'false'`.

## Before going live - check in the dry-run logs

- The `[DRY RUN] would add note:` line: the **company id** is not empty. If empty, the log prints the company's field names so the right one can be added in `companyIdOf()`.
- The note is saved through the CRM `updateCase` call keeping the ticket's current status. Do one test on a single ticket and confirm the note appears and the status doesn't change.
