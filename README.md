# PortWatch VI Notifier

Checks [PortWatch VI](https://portwatch-vi.xyz/) every 15 minutes on GitHub Actions and sends single-line toast notifications via [ntfy.sh](https://ntfy.sh/), ranking **Windows + NVIDIA** builds only:

- **New #1** — a build becomes #1 among Windows + NVIDIA builds (high priority).
- **New in top 3** — a build enters the Windows + NVIDIA #2 or #3 spot for the first time (default priority; comebacks don't re-alert).

Non-qualifying builds (like Linux-only or AMD-only ports) are excluded and never appear in alerts. A build qualifies as **Windows + NVIDIA** when the site has an `NVIDIA+Windows` tester filter for it (or, if no filters object is present, when both its declared `platforms` and `gpus` arrays include them).

## Subscribe

1. **Phone**: install the **ntfy** app (Google Play / App Store), tap **+**, and subscribe to your private topic on `ntfy.sh`.
2. **PC**: open [https://ntfy.sh/app](https://ntfy.sh/app) in Chrome or Edge, subscribe to the same topic, and allow notifications (you can install it as an app from the address bar so it stays running).

The topic is stored as the `NTFY_TOPIC` repository secret — never commit it.

## Change the rules

- **Schedule**: edit the `cron` expression in `.github/workflows/check.yml`.
- **Filters / thresholds**: edit `check.mjs` (`MIN_TESTERS`, `hasWindows`, `hasNvidia`, or the alert conditions).
- **Re-trigger initial test**: delete `state.json` and run the workflow manually from the Actions tab.

## Local dry run

```powershell
$env:DRY_RUN = "1"
node check.mjs
```
