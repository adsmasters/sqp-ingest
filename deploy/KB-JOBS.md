# Amazon Wissensbasis (Knowledge Base): server jobs

Three small jobs run on the Hetzner server next to the other sqp-ingest jobs. They use the same `/opt/sqp-ingest/.env`
(`SUPABASE_URL`, `SUPABASE_SERVICE_KEY`) because the knowledge base tables live in the same Supabase project.
**No new secret goes on the server.** The Anthropic key is deliberately NOT here (nobody reading the server, including a helper over ssh, can find it): it lives only in the backend's Vercel project as `ANTHROPIC_API_KEY_KNOWLEDGE_BASE`. The quarterly job sends each prompt to the backend route `/api/kb/ai` (address `KB_AI_URL`, set in `kb-quarterly.service`, not a secret) and signs the request with the `SUPABASE_SERVICE_KEY` it already has (HMAC; the key itself is never sent, requests older than 5 minutes are refused).

| Job (name in `server_job_runs`) | When | What it does |
|---|---|---|
| `kb/backup` | daily 17:00 UTC (22:30 IST) | writes `kb-backup-YYYY-MM-DD.json.gz` to `/var/backups/sqp-kb`, reads it back to check it, only then deletes old files. Keeps every day of the last 14 days + the newest file of each of the last 12 months |
| `kb/staff-check` | daily, right after the backup | compares `kb_staff` with `adsdash_staff`; **only reports** (once per difference) via Slack/alert queue; never changes a list |
| `kb/quarterly` | 1 Jan / Apr / Jul / Oct, 03:00 UTC (08:30 IST) | checks every link (ok / broken / login / blocked), then asks Claude for text **suggestions** (max `KB_MAX_PROPOSALS`, default 40). Suggestions wait on the approval page; nothing is applied by the job |

## Before the first start
1. Run the database update once in the Supabase SQL editor: `adsmasters-platform/apps/amazon-knowledge-base/supabase/migrations/20261130090000_kb_proposals.sql`
   (checks: `.../supabase/verify/20261130090000_kb_proposals_verify.sql` → "ALL CHECKS PASSED"; undo: `.../rollback/...`).
2. In the **backend** Vercel project (ppc-callback) add the environment variable `ANTHROPIC_API_KEY_KNOWLEDGE_BASE` (mark it Sensitive), optionally `KB_AI_MODEL` (default `claude-sonnet-5-5`), then deploy the backend so the new route `api/kb/ai.js` is live. Check it answers: `curl -s -X POST https://ppc-callback.vercel.app/api/kb/ai` must reply `401`/`400` (not `404`/`500 not configured`).

## Install (on the server)
```bash
cd /opt/sqp-ingest && git pull
cp deploy/systemd/kb-daily.service deploy/systemd/kb-daily.timer deploy/systemd/kb-quarterly.service deploy/systemd/kb-quarterly.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now kb-daily.timer kb-quarterly.timer
systemctl list-timers 'kb-*'
```

## Try it by hand (safe)
The `.env` is loaded through systemd (as in `deploy/README.md` step 5): in a plain login shell the database variables are missing, and systemd's file format is not shell syntax.
Use this form (replace the last words as needed):
```bash
RUN="systemd-run --wait --collect --pipe -p EnvironmentFile=/opt/sqp-ingest/.env -p WorkingDirectory=/opt/sqp-ingest"
$RUN -E KB_BACKUP_DIR=/var/backups/sqp-kb /usr/bin/node kb-backup.mjs            # one backup now
$RUN -E KB_STATE_DIR=/var/lib/sqp-kb /usr/bin/node kb-staff-check.mjs             # staff comparison (sends a message only if the lists differ)
$RUN /usr/bin/node kb-quarterly.mjs --links-only --limit 20                       # check 20 links, no AI
$RUN /usr/bin/node kb-quarterly.mjs --links-only                                  # check all links (about 30 minutes), no AI
$RUN -E KB_AI_URL=https://ppc-callback.vercel.app/api/kb/ai /usr/bin/node kb-quarterly.mjs   # links + AI suggestions (KB_AI_URL is set in the service file, not in .env, so a hand run must pass it)
```
**Exit codes of the quarterly job:** 0 = fine (also `--links-only`/`--limit` runs). 1 = the run was useless or broken: every AI call failed (check the Vercel route, that `ANTHROPIC_API_KEY_KNOWLEDGE_BASE` is set there, and that `SUPABASE_SERVICE_KEY` is identical on the server and in Vercel), a full run had no `KB_AI_URL`, or the job crashed. That shows as `failed` in `server_job_runs` and as a failed systemd unit. Topics whose AI call failed (or that were beyond the `KB_MAX_PROPOSALS` cap) are looked at again by the next run, so after fixing the cause a hand re-run continues with them (it re-checks all links first, about 30 minutes).
The quarterly job makes ordinary web requests to Amazon, Loom and Google (one at a time, 1.5 s apart). It never calls an ads API and never writes to a campaign.
A hand run does not take the shared lock (`/run/sqp-heavy.lock`) that the timers use: do not start the full quarterly run close to 18:00 UTC (23:30 IST), when the night chain starts.

## Restore
```bash
RUN="systemd-run --wait --collect --pipe -p EnvironmentFile=/opt/sqp-ingest/.env -p WorkingDirectory=/opt/sqp-ingest"
$RUN /usr/bin/node kb-restore.mjs /var/backups/sqp-kb/kb-backup-2026-12-01.json.gz               # dry run: shows what would be written
$RUN /usr/bin/node kb-restore.mjs /var/backups/sqp-kb/kb-backup-2026-12-01.json.gz --apply       # writes (upsert; never deletes)
$RUN /usr/bin/node kb-restore.mjs <file> --apply --tables kb_topics,kb_notes                      # only some tables
```
Not restored by default: `kb_staff` (managed on purpose), `kb_topic_versions` and `kb_link_checks` (history, generated ids).

## Slack alerts for the jobs themselves (done 2026-12-02)
A staff-list difference reaches Slack through `notify.mjs` (alert queue, forwarded by the watchdog). A failed or missing run of the jobs themselves is reported by the
GitHub watchdog, because `kb/backup`, `kb/staff-check` and `kb/quarterly` are listed in `SERVER_JOBS` (`server-job-alerts.mjs`):

| Job | Expected | Reported when |
|---|---|---|
| `kb/backup`, `kb/staff-check` | daily 17:00 UTC (22:30 IST), from 2026-12-02 17:00 UTC | the last run failed; no success for 27 h; nothing ran 12 h after the start (05:00 UTC, 10:30 IST, next morning) |
| `kb/quarterly` | 1 Jan / Apr / Jul / Oct 03:00 UTC (08:30 IST), from 2027-01-01 | the last run failed; no success for 96 days; the first planned run (1 Jan 2027) did not happen (reported from 15:00 UTC) |

Runs made by hand BEFORE a job's start date do not count (so test runs never hide a missing timer). Nothing is reported for `kb/quarterly` before 1 Jan 2027.
If you change a timer's time or the install day, change `seit` / `fristH` in `server-job-alerts.mjs` and its test `tests/kb-watchdog-entries.test.mjs` as well.

## What the quarterly job will and will not request
Only `https://` addresses that resolve to public internet addresses, at every redirect hop (at most 5, followed by the job itself). It refuses localhost, private and
link-local ranges (including the cloud metadata address 169.254.169.254), internal host names (`.local`, `.internal`, ...) and addresses with a user name/password.
Such a link is recorded as "blocked" (not checked), never as broken. ClickUp links are never requested (they need a login).
