.pragma library
// Probe.js — how the service starts a one-shot command. Pure JS so the command
// shape and the deadlines are unit-tested without QML (tests/deadline.test.mjs).
//
// v0.7.10, marketplace review #16029 (same finding as on a sibling plugin):
// every `tailscale` call ran bare behind a `.running` guard, `refreshing` gated
// the open-poll on the status run finishing, and `busy` (the toggle) summed
// the `.running` flags of twelve processes — a CLI hung on a daemon that was
// not answering kept all of that stuck until the shell restarted, and the
// 15 s pollWatchdog only reaped three of the probes. Every one-shot command
// now goes through timeout(1):
//
//   timeout -k 1 <deadline> <command> [args]
//
// timeout puts itself and the command in one process group; at the deadline
// the whole group gets SIGTERM, a second later SIGKILL — a stalled helper
// takes its children with it. The run then exits non-zero (124, or 137 after
// a KILL), its partial output is rejected by the parsers (JSON.parse guards in
// Model; the previous sample stays) and `running` clears on process death,
// which re-arms the guard for the next tick. Exit codes and deadline hits are
// exposed in the status() IPC verb under `probe`; a deadline hit also puts a
// line in lastError, which the panel shows under the hero.
//
// Deadlines are per command, whole seconds, at least 5x the runtime measured
// on the reference machine with tailscaled running and connected (three runs
// each: which 1 ms, status --json 7/8/8 ms, debug prefs 6 ms, exit-node list
// 7 ms, switch --list 6 ms, exit-node suggest 6 ms, systemctl is-active 4 ms,
// id 0–1 ms), never under 2 s. The status tick takes one step up (5 s): it is
// the probe that runs while tailscaled is still coming up after boot (the 2 s
// startup ramp) and the one the old pollWatchdog was added for. Two commands
// wait on a person and get human-scale limits: `tailscale up` (no --timeout of
// its own — it blocks until the browser login the plugin opened is done; the
// login belongs to tailscaled, so a killed CLI cancels nothing) and the pkexec
// operator prompt (a password being typed). Writes and visible side effects
// were not timed; they are pinned at 8 s (switch: 30 s — the new account may
// start its own login).

var TIMEOUT = "/usr/bin/timeout"
var KILL_AFTER_S = 1

// Milliseconds a run may take before it is terminated. One key per Process.
var DEADLINE_MS = {
  which: 2000,      // which tailscale — the install check
  status: 5000,     // tailscale status --json — the refresh tick (30 s; 5 s while the panel is open)
  prefs: 3000,      // tailscale debug prefs — every refresh
  exitList: 3000,   // tailscale exit-node list — every refresh
  accounts: 3000,   // tailscale switch --list --json — every 60 s
  suggest: 3000,    // tailscale exit-node suggest — on the Exit Nodes tab
  receive: 2000,    // systemctl --user is-active — every refresh
  receiveSet: 8000, // systemctl --user enable|disable --now — a write
  userId: 2000,     // /usr/bin/id -un — once, before the operator prompt
  action: 8000,     // tailscale down — a write
  switch: 30000,    // tailscale switch <id> — the new account may start its own login
  login: 120000,    // tailscale up — blocks until the browser login the plugin opened is done
  exitNode: 8000,   // tailscale set --exit-node=… — a write
  operator: 120000, // pkexec tailscale set --operator — includes the password prompt
  prefSet: 8000,    // tailscale set <pref> — a write
  rename: 30000     // tailscale set --nickname=… — a write; for another profile it is
                    // switch → rename → switch back, and a switch may wait on a login
}

// v0.7.12, marketplace review #16201: the deadlines above bound runtime
// alone, so a run that printed without end could still exhaust memory before
// its deadline. Every output stream now also has a character budget: a stream
// that passes it stops its run at once — SIGTERM to the timeout wrapper,
// which forwards it and SIGKILLs the group a second later, the same reap the
// deadline performs. An over-budget run is never parsed, counts as a failure
// and says why in lastError.
//
// v0.8.0, marketplace review #18018: the budget is enforced before the
// buffer, not after it. The engine's own collector holds every byte it reads
// and the stop above is asynchronous, so watching its length left more than
// the budget in memory while the stop took effect. BoundedStdio.qml is now a
// streaming parser: the engine hands each chunk over and keeps nothing, the
// component keeps at most the budget (Model.capStream) and counts the rest.
//
// Sized from the reference machine: `status --json` is 68 kB for 45 peers
// (about 1.5 kB per peer), so 8 Mi characters leaves room for roughly 5,500
// peers. The other JSON streams (prefs, exit-node list, account list) are
// under 2 kB here. stderr is diagnostics only and is never parsed. `id -un`
// is one short line.
var MAX_CHARS = {
  status: 8 * 1024 * 1024, // tailscale status --json — stdout
  default: 2 * 1024 * 1024, // every other stdout stream
  stderr: 64 * 1024,        // every stderr stream
  login: 64 * 1024,         // tailscale up — a login URL and a few status lines
  userId: 256               // /usr/bin/id -un
}

// v0.8.0: characters the streams dropped past their budgets, summed over
// every BoundedStdio of this engine. A .pragma library is one instance per
// engine, so the collectors (which import it) and the service (which reports
// the count under `probe.overBudgetDroppedChars`) share it without wiring
// each stream to the service. The per-run count of an over-budget stream is
// still an over-budget run (probeOverBudgets); this says how much was lost.
var _droppedChars = 0

function noteDropped(chars) {
  var count = Number(chars)
  if (count > 0) _droppedChars += count
}

function droppedChars() {
  return _droppedChars
}

// [timeout, -k, 1, <seconds>, argv…]. The deadline rounds UP to whole seconds.
function wrap(deadlineMs, argv) {
  var out = [TIMEOUT, "-k", String(KILL_AFTER_S), String(Math.ceil(deadlineMs / 1000))]
  for (var i = 0; i < argv.length; i++) out.push(argv[i])
  return out
}

// A probe script under /bin/bash, its own arguments after the path.
function script(deadlineMs, scriptPath, args) {
  var argv = ["/bin/bash", scriptPath]
  if (args) {
    for (var i = 0; i < args.length; i++) argv.push(args[i])
  }
  return wrap(deadlineMs, argv)
}

// v0.7.12: what pollWatchdog does with a poll when it fires. It is armed for
// the runs a refresh launched and fires 15 s later, so it must not stop a run
// that began after it was armed: that one has had no 15 s, and is not the run
// that looked hung.
//   "idle"  the poll is not going.
//   "stop"  it was launched before the watchdog was armed: it has had its 15 s.
//   "watch" it was launched after: leave it, and watch it in its own turn.
function watchdogVerdict(armedGen, launchGen, running) {
  if (!running) return "idle"
  return armedGen === launchGen ? "stop" : "watch"
}
