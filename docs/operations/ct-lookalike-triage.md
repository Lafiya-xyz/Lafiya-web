# Triage: look-alike domain alerts (CT monitor)

Issue #1033. The workflow `.github/workflows/ct-lookalike-monitor.yml` runs
`scripts/ct-lookalike-monitor.ts` every day at 05:30 UTC. It queries crt.sh
for homoglyph, typo and brand-token variants of the Lafiya domains
(`lib/qr/ctLookalikeMonitor.ts`) and reports any look-alike name it finds.

## What the alert means

- **Look-alike names found.** A certificate exists for a domain that imitates
  Lafiya. Attackers use these to print fake cards whose QR code leads to a
  convincing copy of the card page.
- **Failed crt.sh queries.** The run could not check every variant, so coverage
  for that day is incomplete. Re-run the workflow (`workflow_dispatch`) before
  you assume there is nothing to see.

The alert goes to `SECURITY_ALERT_WEBHOOK_URL`. The workflow run also fails, so
GitHub notifies watchers.

## Triage steps

1. Open the workflow run and read the JSON report in the log (`lookalikes`,
   `failedQueries`).
2. For each look-alike name, decide whether it is an actual threat:
   - Check the certificate issuance date and issuer on crt.sh.
   - Load the site in a sandboxed browser. Do **not** enter any patient data.
     Note whether it shows a Lafiya card, a Lafiya logo or a verified badge.
   - Check WHOIS and DNS for the registrant and hosting.
3. **Unrelated registrations are expected.** "Lafiya" is a Hausa word meaning
   health, so unrelated businesses may register names containing it. Mark them
   as dismissed in the triage log. Do not expand the blocklist for them.
4. For a real impersonation, do the following:
   - Post the domain and evidence in the security channel. Do not forward
     patient data.
   - Warn responders if the fake card is in active use. Use the copy in
     `app/scan/scanner-view.tsx` ("Possible fake Lafiya card").
   - Submit an abuse report to the registrar and hosting provider. Legal
     takedown is out of scope for this runbook.
   - Confirm `lib/qr/canonicalOrigins.ts` still lists the genuine hosts, and
     that `public/.well-known/lafiya-origins.json` matches.
5. If the failures repeat for more than one day, check crt.sh availability.
   Then re-run the job. Escalate to the platform on-call if it persists.

## Re-running and tuning

- Run it manually: Actions → "CT look-alike domain monitor" → Run workflow.
- Locally: `node scripts/ct-lookalike-monitor.ts` (no dependencies, needs
  network access to crt.sh).
- To change the variants, edit `generateLookalikeLabels` and
  `MONITORED_TLDS` in `lib/qr/ctLookalikeMonitor.ts`. Add a test in
  `tests/qr/ctLookalikeMonitor.test.ts` for each change.
- To add a genuine host, update `CANONICAL_CARD_HOSTS` and the published
  `public/.well-known/lafiya-origins.json` in the same change.
