# Server updates

## Launcher ownership and compatibility

A [stable launcher](../../apps/server/src/serviceLauncher.ts) owns the runtime selected by systemd,
launchd, or Task Scheduler and is the only runtime writer of durable service state. Server children
request updates over inherited IPC and never rewrite their service definition. Foreground CLI
processes do not self-update.

Remote updates replace only the server child, not the launcher, so every existing background service
lags behind after a launcher-protocol bump. Keep new server runtimes compatible with the previous
launcher protocol unless impossible, and validate protocol compatibility during preflight.

Older launchers give a trial a fixed deadline, and a fix to it never reaches a service that already
runs one. So a launcher that waits for migrations says so in its context, and without that the
staged target's preflight refuses a remote update that is likely to outlast the deadline and points
at `t3 update --yes`. Do not infer this from the protocol, which did not change, or from the
installed unit: a committed update repoints the unit while the old launcher keeps running. The first
nightlies that wait do not say so and are treated like older launchers. That refuses only a retry
after a timeout, since they have already run the migrations that are too slow. A local
`t3 update` passes the same arguments, but must never be refused this way: it has no deadline and is
the way out. Only the server's own request runs the preflight with the launcher's context and no
agent thread id. A local update clears the context, but older CLIs pass on what their shell
inherited. T3 terminals and most agents set the thread id, which covers those; an agent shell that
does not can still be refused, so the message says to use a terminal outside T3 Code.

Installations use exact versions and stage/preflight before publishing an immutable runtime so
restarts never depend on npm cache eviction or a moving tag.

## Commit boundary and database rollback

1. Record the pending update durably (atomic rename + fsync) before stopping the old child.
2. Refuse the update if a database snapshot will not fit on disk. The launcher copies the main file
   under a WAL read transaction while the server runs, reflinking it on Linux when the filesystem
   can. A reflink costs time per extent, so cloning a fragmented database can take as long as
   copying it; neither should count as downtime. The space check only covers a clone, so a failed
   reflink falls back to the offline copy instead of a full copy beside the live server. Before
   the clone, the launcher retries a best-effort checkpoint up to the snapshot. This makes it
   unlikely that a later checkpoint writes the main file mid-clone, which on XFS stalls every
   reader behind the clone. A long-running older reader can still prevent it, and the clone goes
   ahead anyway because correctness comes from the WAL. The offline backup clones after the stop
   where a clone can't run beside the server: macOS `cp -c`, XFS before Linux 6.7 and btrfs
   before 6.10, which block every read for the whole clone. The launcher copies the WAL after
   shutdown and checks that SQLite sees the same page count and latest event as the stopped
   database; a failed check falls back to an offline copy.
   Never overwrite a published snapshot on retry. Files outside SQLite (such as attachments) are
   outside rollback.
3. Start the new runtime as a trial. It must finish migrations, acquire fallible dependencies, bind
   HTTP, and hold long-running roots at the activation gate before reporting `prepared`.
   Migrations scale with the database, so the trial reports `migrating` while they run and the
   launcher restarts its deadline on each report. Launchers that predate the report ignore it.
4. Only after the launcher commits the new version durably and replies `committed` may the child
   release activation gates and accept work. A failed or timed-out trial stops and restores the
   snapshot before booting the old version. Another process (a CLI command, a duplicate server, a
   `sqlite3` session) can have the database open, and copying over files it holds corrupts the
   restore. Copy in place under SQLite's exclusive lock. SQLite grants it only when no other
   connection holds state for the database, and a connection that opens or first reads later
   waits. That needs a copy into the same file: macOS `cp -c` replaces the file, so there a
   connection opened earlier keeps the old one. If a process keeps the database open, restore
   into a new file and rename it into place, so that process keeps the old files. Copy in place
   without the lock only when nothing shows another process: SQLite cannot lock the file at all
   (a full disk, not a database), or on Windows, where the lock is untested. Keep that snapshot
   through service restarts in case the old version cannot open the restore. Mark it `.retained`
   only after recording the outcome.
   The next valid update request reclaims it even if a reinstall cleared the update record.

## Client acknowledgement

An accepted update RPC is only pending. Clients correlate the launcher's update ID with the
reconnected ready state to distinguish commit from rollback. Desktop updates use a two-phase handoff
(prepare token while connected, commit after receiving it) because installing stops the bundled
backend.

## Recovering interrupted threads

- On startup, retire effects tied to the lost process before admitting new work.
- Persist restart-continuation intent in the durable outbox and wait for activation before running
  it so slow providers never delay readiness or the launcher's commit boundary.
- Cap consecutive crash recoveries per unfinished turn so a crashing turn cannot loop forever.
- Never auto-continue a turn that is archived, settled, snoozed, user-stopped, or waiting on a
  blocking user action (approval, question, or secret).

### Claude CLIs outlive the server (Linux)

On Linux a Claude CLI runs detached so its background tasks and Monitors survive a restart
([claudeDetachedCli.ts](../../apps/server/src/orchestration-v2/Adapters/claudeDetachedCli.ts)).

- It is started with `setsid`. Its stdin is a FIFO that the CLI holds open read-write, so it never
  sees EOF when the server goes away. Stdout goes to a file. A graceful shutdown releases the CLI
  instead of interrupting it, and nothing else may kill its process group on the way out.
- The next server claims the CLI by thread and session, replays stdout from the last line it had
  consumed, and lets the SDK's `initialize` re-initialize the running CLI. A CLI that went idle while
  no server was attached gets one synthetic empty `result`, so the resume turn settles.
- Recovery still cancels the cut-off run but keeps the background-task roster for a thread whose
  CLI is alive. It continues with a `restartReattach` run, which resumes without a prompt or the
  usual restart note. A CLI that no thread claims after a grace period is killed.
- The MCP shell token baked into the CLI's environment belongs to the old server, so it is aliased
  to the new session's credential on reattach.

### Codex app-servers outlive the server (Linux)

One app-server serves every Codex thread of an instance, so it listens on a Unix socket instead of
the server's pipes ([codexDetachedServer.ts](../../apps/server/src/orchestration-v2/Adapters/codexDetachedServer.ts)).
A state directory whose path is too long for a socket falls back to pipes, and its turns are cut.

- A stopping server hangs up only when a turn can be taken over. Otherwise the app-server stops
  with it. Once it hangs up, nothing may report a termination or send an interrupt, because either
  would end the runs it hands over.
- `state.json` records the running turns and their completed items, because Codex cannot tell which
  items T3 Code already stored. The next `thread/resume` asks for the turns, and the takeover replays
  only what was missed before it passes on live messages.
- The taken-over turn gets a provider turn id of its own. Reusing the native turn's id would move
  the cut-off run's record to the new run.
- A turn that uses Codex's own subagents cannot be followed from its parent alone, so it is
  interrupted and continued with the usual note.
- Codex closes the connection on frames over 16 MiB and messages over 64 MiB, which would end every
  thread on it. Large messages are split, and larger ones are refused.
