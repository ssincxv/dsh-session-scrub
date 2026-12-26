# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.5.0] - 2026-12-26

- Support DSH 0.3.0-rc.5 alongside rc.2 through rc.4 and check the active plugin version in each integration run.
- Upgrading from npm 1.3.0 also brings the preview, local recovery and cleanup safeguards described in 1.4.0.

## [1.4.0] - 2026-12-23

- Require an expiring preview and check session ownership and activity again at confirmation.
- Move logs to local recovery. Restore logs and reclaimed attachments with lib/restore.js.
- Disable automatic orphan deletion. Limit spill cleanup to the current store and keep shared tasks and image caches.
- Make attachment reclaim opt-in, check inventory and deadlines, and scope progress to each operation.
- Add host, client, recovery and isolated Harness tests.

## [1.3.0] - 2026-12-19

- Support DSH `0.3.0-rc.4` alongside rc.2 and rc.3 under the existing npm package name.

## [1.2.0] - 2026-12-17

### Changed

- Declared compatibility with DSH `0.3.0-rc.2` and `0.3.0-rc.3` in `engines.dsh`,
  so rc.3 no longer rejects the plugin as an incompatible version.

## [1.1.0] - 2026-12-15

### Changed

- Adapted the browser registration, host routes, and cleanup guard to DSH
  `0.3.0-rc.2` and its default JSONL session store. Sessions without a dedicated
  JSONL log are refused before any deletion.
- Published the fork as `dsh-session-scrub-rc2` on npm.

## [1.0.0] - 2026-11-10

First public release.

### Added

- Session context-menu action **Scrub this session** (localized zh/en).
- Complete local cleanup of one session: log directory, subagent descendants,
  scheduled tasks that reference it, workspace accounting, pin/archive entries,
  projection-cache document, and per-session spill directories.
- Reference-aware attachment reclaim: attachment objects are removed only when
  no surviving session cites them, and only after a configurable draft grace
  window. A removed object also clears the derived request-image cache.
- Automatic orphan sweep after every scrub (sessions that no workspace accounts
  for, plus subagents whose parent log is gone).
- Live progress in the confirmation dialog while the background reclaim runs.
- Configuration: `attachmentSweep`, `orphanSweep`, `orphanMinimumAgeHours`,
  `draftGraceMinutes`, `sweepBudgetSeconds`, `diagnostics`.

### Safety

- Running sessions and the session open in the conversation view are refused.
- Running subagent children are skipped instead of deleted.
- An unreadable workspace registry skips the orphan sweep entirely rather than
  treating every session as unowned.
- Every removal path is verified against the session store, and a half-failed
  removal keeps its workspace slot instead of leaving a hidden log behind.

### Known limitations

- Deletion is irreversible; there is no recycle bin. Use `dsh-session-purge` if
  you want an undo window.
- Server-side copies of uploaded session logs are not deleted.
- Verified on DSH `0.2.2-rc.1`, Windows 11, Node 24. macOS/Linux untested.
- Workspace detach uses the non-public `detachSession` method; a Harness build
  without it reports a warning instead of silently failing.
