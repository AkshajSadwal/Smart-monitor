# Smart Monitor

Smart Monitor is a local-first desktop app for tracking topics on X. It ranks matching posts against your watchlists, tracks engagement changes and can send Windows notifications while the app runs in the system tray.

## Windows installation

The Windows Preview targets **Windows x64**. On the [GitHub Releases page](https://github.com/AkshajSadwal/Smart-monitor/releases), download the setup executable and its SHA-256 file when they are available. Compare the published digest with `Get-FileHash -Algorithm SHA256 <installer-path>` in PowerShell before running setup. Check the release notes for the installer’s signing status.

Setup includes Node.js, Python and the required packages. Open Smart Monitor from the Start menu or desktop shortcut. Linux and macOS packages support simulated data and local imports. The bundled collection runtime is Windows x64 only.

## Getting started

1. Open **Watchlists**, choose **Use SQLite example**, and save the example watchlist.
2. Select **Start monitoring**. New profiles start paused in **Simulated** mode, which uses local example posts.
3. Open **Post feed** to inspect matches and ranking reasons. Adjust freshness, quality filters, quiet hours and notification limits in **Settings**.
4. Close the dashboard to leave monitoring in the system tray. The tray menu can start the app at sign-in or quit it completely.

**Data Sources** also supports manually sharing an X post or importing selected JSON or JSONL records. The import dialog offers a sample file. Manual imports match watchlists locally and generate no alerts.

## Watchlist templates and recommendations

Use **Watchlists → Browse templates** to choose a topic. Each draft starts paused. Review the starter terms, exclusions, date window and intent, then try **Test watchlist**. Advanced controls include matching rules, quality levels and alert limits. Saving a template creates a separate watchlist.

The dashboard balances close scores across authors and topics. The feed retains score and date sorting. Words in web addresses alone do not count as topic evidence. Release and news intent give engagement slightly more influence than technical tutorials or hiring. A mismatch keeps a post silent even when it goes viral. Three or more saved or rated posts can influence future recommendations from that author. Remove individual ratings or set the feedback weight to zero in Settings.

## Reviewing vacancies

Choose **Browse templates → Internships**, select preferred roles or leave them empty, then customize work mode, applicant country, pay period, minimum, experience and education. Use **Guided setup** to enter your own topics. Paid fellowships can appear in the internships view. Vacancy checks exclude explicitly unpaid roles, commission-only offers and recruitment fees. Leave the minimum blank to apply no numeric threshold. Unknown pay can be included for review. The preferred city is a review cue. **Needs verification** contains possible matches. Open **View & verify** and check the employer’s official listing yourself. Pasting public listing text assists local extraction. Check the role, deadlines, location, eligibility and fixed pay for the selected period before confirming. Convert foreign pay using current rates yourself. Reviews expire after 24 hours or earlier if the deadline passes. A changed listing or watchlist may require a new review.

**Saved** is a bookmark within the local retention window. Export settings, watchlists and saved IDs from **Settings → Privacy and data**. Keep the exported file private.

## Automatic X collection

Automatic collection starts off. Enable it only if X has authorized automated reads using this integration. Signing in and acknowledging permission in the app do not grant that authorization. If authorized, open **Data Sources → Local X Account**, acknowledge permission, sign in and confirm your profile, then enable collection for the account. Smart Monitor stops or suspends collection when it encounters a restriction, verification challenge or rate limit. [X Automation Rules](https://help.x.com/en/rules-and-policies/x-automation)

Browser confirmation, the local collection grant and the last successful search are shown separately. A valid grant can coexist with a worker failure. Older errors lack detailed cause codes. Schedule estimates use the most recent search batch, with a four-request fallback when history is missing. Actual setup cost varies. Each outgoing attempt still counts, and a failure can consume part of the budget.

The app shares a rolling budget of 60 requests per hour and 600 per day across accounts. **Data sources → Advanced** shows recent usage. Following sync and engagement refresh default to off when every active watchlist uses vacancy checks. Change them independently under **Settings → Advanced**. Cached X previews can expire after 24 hours even when a watchlist accepts older posts.

Search results depend on X availability and applicable request limits. When multiple accounts are configured, each collection cycle checks one account’s assigned watchlists. Ranking and duplicate detection are heuristic. The integration cannot retrieve previously liked posts. Long-term everyday usage testing is pending.

## Local data and privacy

On Windows, the default profile is `%LOCALAPPDATA%\X Smart Monitor`. Posts, watchlists, preferences and alert history are stored in SQLite. **The SQLite database is not encrypted at rest.** Saved sign-ins use an isolated browser profile and operating-system credential protection. Opening X, enabling automatic collection, or choosing to load an official embed connects to X.

Closing or updating the app preserves the profile. Interactive uninstall offers to erase app-managed history and sign-ins. Independently created backups are managed separately.

## Build from source

Smart Monitor uses Electron, Next.js, React, TypeScript, Fastify, SQLite and a local Python collection worker. To build on Windows x64, use Node.js 24.22.3 or later in the 24.x series.

```powershell
npm.cmd ci
npm.cmd run build
npm.cmd run desktop:python
npm.cmd run start -w @monitor/desktop
```

Run `npm.cmd run typecheck`, `npm.cmd run lint` and `npm.cmd test` to verify the source. Run `npm.cmd run desktop:package -- --verify-stage` to check packaging inputs without building an installer.

## Licenses and attribution

This repository does not declare a project-wide open-source license. Third-party components retain their own licenses and notices. See [Third-party notices](THIRD-PARTY-NOTICES.md).

### Packaging security

Build from a trusted checkout and a private, trusted download cache. Keep checksum verification enabled. The desktop builder still requires tar 7 through its packaging and native rebuild tools. Untrusted archives could cause path traversal or resource exhaustion during a build. Use an isolated, unprivileged builder and discard any untrusted cache before packaging. Upgrade to a builder supporting patched tar (8.0.2 or newer) when available.

Legacy archive and temporary-file helpers also depend on glob 7. Braces in the working directory can interfere with absolute ignore rules. The packaging script rejects braces in build and output paths and stages files from an allowlist. These tools are development dependencies. Run `npm audit` and `npm audit --omit=dev` separately and review the staged runtime lock before release.
