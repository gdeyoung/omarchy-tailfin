# Tailfin for Omarchy

One panel for the whole tailnet. Connection state, exit nodes picked from one
list, Mullvad regions, and every machine with Taildrop, SSH, and traffic
counters — a keystroke from the bar, no browser required.

![Tailfin overview](preview.png)

## The problem

Omarchy ships a first-party Tailscale panel, but it stops short: exit nodes are
pick-then-click with no visible on/off state, there's no Mullvad picker, no
machine list, no file actions, and health warnings can't be dismissed. A
tailnet with dozens of peers does not fit one scroll, and anything serious
means opening a terminal or the web console.

Tailfin is a fork of the stock `omarchy.tailscale` panel that finishes the job:

- **Connection** — hero state with on/off toggle, this-device identity, the
  connection row (profile switching, plus an inline rename: the pen, the row
  itself with one profile, or `Shift+R`), health warnings you can acknowledge
  (and re-arm), and preference toggles (route-all, accept-dns, shields-up,
  allow-LAN)
- **Exit Nodes** — every tailnet exit node in a pick-one list: a radio marks
  the node that is routing your traffic, the whole row is the click target,
  and the chosen row is inert — the banner's **Disconnect** button or "None
  (direct)" is the way out. A failed switch is reported right under the
  header. The banner keeps the current node visible even when its row is
  filtered out or scrolled away, and Tailscale's suggested node is one row
  away
- **Mullvad** — the full region list, searchable, with a slider per region
  (the tab hides itself on tailnets without Mullvad exit nodes)
- **Machines** — the whole peer list with traffic counters, Taildrop send,
  one-click SSH in a foot window, copy menu, and offline peers collapsed
  behind a count

Only the Machines tab is a scrolling list. The other tabs fit one view until
health warnings or extra profiles push them past the panel's height cap —
then they scroll too.

<details>
<summary>See the tabs</summary>

| Connection | Exit Nodes |
|---|---|
| ![Connection](docs/connection.png) | ![Exit Nodes](docs/exitnodes.png) |

| Mullvad | Machines |
|---|---|
| ![Mullvad](docs/mullvad.png) | ![Machines](docs/machines.png) |

</details>

## Screenshots

All images in this repo are **synthetic mockups** (`docs/panels.html`,
`docs/poster.html` — regenerate with any headless Chromium). They contain no
real machine names, IP addresses, or tailnet identifiers.

## Keyboard

- `h`/`l` or arrows: switch tabs · `1`–`4`: jump to tab
- `t` toggle Tailscale · `r` refresh · `Shift+R` rename the connection (Connection tab)
- In the rename field: Enter saves, Esc cancels, clicking away cancels
- `c`/`n`/`d` copy selected peer's IP/name/DNS · `s` Taildrop to peer
- In Machines/Mullvad search: `j`/`k` move, Enter activates, Esc clears

## Install

**Manual setup — Tailfin reads Tailscale; the plugin installs neither.**
Tailfin needs the `tailscale` CLI and a running `tailscaled`; `wl-copy` is
needed for copy actions. On Omarchy the Tailscale entry in the Omarchy menu
sets both up (`omarchy-install-service-tailscale`: installs the package,
enables `tailscaled`, sets operator mode — one password prompt). The plugin
itself installs nothing and starts nothing.
Elsewhere: `sudo pacman -S tailscale && sudo systemctl enable --now tailscaled`.

```sh
omarchy plugin add https://github.com/gdeyoung/omarchy-tailfin.git --enable
omarchy plugin disable omarchy.tailscale   # replaces the stock panel
```

### One-time operator setup

Reading status always works. Changing anything — toggling the connection,
switching exit nodes, preferences — needs Tailscale's operator mode, once:

```sh
sudo tailscale set --operator=$USER
```

The panel detects the locked state and shows an **Authorize** row until it's
done (it runs `pkexec tailscale set --operator=$USER` for you — one password
prompt, once per machine; the same one-time unlock Trayscale uses). sudo is
not required by the plugin itself; this command only changes Tailscale's own
access control.

## Taildrop

- **Send** — the paper-plane button on any machine opens your file picker;
  Omarchy's `omarchy-tailscale-send` helper ships the file
- **Receive** — the TAILDROP toggle on the Connection tab starts/stops the
  `omarchy-tailscale-receive` user service (drops into `~/Downloads` with a
  notification)

## IPC (testing)

`qs -p /usr/share/omarchy/shell ipc call gdeyoung.tailfin <verb>` — verbs:
`open`, `close`, `toggle`, `status`, `tab <name>`, `refresh`,
`exitnode <host|ip|"">`, `ack <warning>`, `unack`, `ssh <host>`,
`receive <on|off>`. `status` carries a `probe` block: the last exit code of
every command the service runs (`-1` = not run yet, `124`/`137` = killed at
its deadline, `15`/`9` = stopped by a signal — past its output budget, which
`overBudgets` counts, or by the 15 s poll watchdog, which logs a line when it
stops something; `9` is also the kill-after of a deadline whose TERM was
ignored), the failure, deadline-hit and over-budget counters since load, the
characters dropped past an output budget (`overBudgetDroppedChars`), and the
deadlines and output budgets themselves; `lastError` is the line the
panel shows under the status line.

## Remove

```sh
omarchy plugin remove gdeyoung.tailfin
omarchy plugin enable omarchy.tailscale   # stock panel back
```

## Credits

Fork of Omarchy's first-party `omarchy.tailscale` panel (MIT), which remains
the foundation — Service and Model logic stay close to upstream so fixes flow
both ways. Tailfin adds the tabs, the exit-node list, machine actions, Taildrop
controls, health acknowledgement, and the connection row (profile switching
and the inline rename).

## Changelog

### v0.8.0

- Exit nodes are a pick-one list now, not a set of switches. A row's radio is
  filled and accent-coloured while that node routes your traffic, the whole
  row is the click target (it was the left 55 %), and the chosen row is
  inert: a radio list has no "off", so clicking the active row no longer
  disconnects it — the banner's explicit **Disconnect** button and "None
  (direct)" are the way out (the banner carried an always-ON switch). A failed
  switch is now reported under the header on the Exit Nodes tab itself; the
  status line lived on the Connection tab only, and an error read dim for the
  2.2 s it also sat in `actionStatus`. The status line is now urgent while an
  error stands.
- Rename the connection inline — the stock 4.6 capability. The ACCOUNT block
  is CONNECTION, sits under the status line, and shows with one profile or
  more (it needed two, so with a single profile the row that could host a
  rename was never on screen). The pen — or the row itself with one profile,
  or `Shift+R` — opens the field; Enter saves, Esc and focus loss cancel,
  and an empty or unchanged name runs nothing. It uses the stock's
  `tailscale set --nickname` plan (switch → rename → switch back for another
  profile), runs under its own 30 s deadline with both output streams
  bounded, and needs the operator like every other change: "Access denied"
  turns into the Authorize row. The editing state lives at the panel, so a row
  rebuilt by an accounts refresh mid-edit comes back with the same draft.
- The output budget is now kept before the bytes are retained, per stream —
  this answers the marketplace review finding on #18018 (Medium, on v0.7.12:
  "Quickshell appends each chunk before the budget check and keeps buffering
  while the asynchronous stop takes effect. Please cap stdout and stderr
  before they enter the collector, or use a streaming parser that retains at
  most the configured budget."). `BoundedStdio.qml` is now a `SplitParser`
  that caps stdout and stderr independently as the bytes arrive, keeps at
  most the configured budget, drops the rest, and counts the dropped
  characters in `status().probe.overBudgetDroppedChars`; `overBudgets` still
  counts over-budget runs, and the poll watchdog is untouched — it still
  stops only the run it was armed over. Measured in the scratch engine: a
  200,000-byte burst on stdout held 1,000 characters (the budget) and
  dropped 199,000, with stderr bounded on its own.
- The Machines scrollbar's hover colour works now: `root.hoverFill` was used
  but never declared, so that binding failed on every hover.
- README: the feature list, the keyboard (`Shift+R`) and the IPC probe block
  follow the panel. The screenshots are still the synthetic mockups from
  earlier versions — they show the old switch idiom and need regenerating
  from `docs/panels.html`.

- Tests: `tests/ux-redesign.test.mjs` — the rename plan against a stub
  `tailscale` (the quoting, the switch back, a hostile nickname), the radio
  rows, the Disconnect button, the StatusLine placement, the editing
  contract, the keys, and the release pins; `tests/output-cap.test.mjs` —
  the collector retains at most its budget on each stream, with a 200 kB
  burst in the scratch engine; `tests/deadline.test.mjs` — the rename's
  guards and deadline.

### v0.7.12

- Every output stream now has a budget (`BoundedStdio.qml`,
  `Probe.MAX_CHARS`; marketplace review #16201). The v0.7.10 deadlines bound
  runtime alone: each run's whole output was collected before it was parsed,
  so a `tailscale status --json` that printed without end would be held in
  the shell until the run ended. Each stream is now watched while the run is
  still going; the first update past its budget stops the run — SIGTERM to
  the timeout wrapper, which SIGKILLs the command's whole process group a
  second later, the same reap the deadline performs. An over-budget run is
  never parsed, counts as a failure, puts "Status printed more than its
  output budget and was stopped" under the hero, and is counted in
  `probe.overBudgets`. Budgets: 8 Mi characters for status (68 kB for 45
  peers here, so room for roughly 5,500), 2 Mi for the other JSON streams,
  64 Ki for every stderr, 256 for `id -un`. The two `tailscale up` buffers
  are capped the same way (`Model.appendBounded`), and the one raw stderr
  that reached `lastError` is elided like every other line, so what crosses
  IPC is bounded as well. Measured in the scratch engine with the real
  service: a 24 MB `status` flood took the shell's peak resident size from
  101 MB to 316 MB on v0.7.11; v0.7.12 stopped the run 0.8 s after it began
  and peaked at 159 MB, then reported the stop and recovered on the next run.
- The poll watchdog no longer stops a run it was not armed over. It is armed
  when a refresh launches status, the exit-node list or the account list, and
  fires 15 s later; it used to stop whatever was running then, which is
  usually not the run it was armed over: a refresh launched inside those 15 s
  (seen on the real bar during this release's live check — the over-budget
  run was stopped before its budget could judge it: exit 15, no budget line),
  or at a short refresh interval a later poll. It now stops only the runs it
  was armed over, watches a later run in its own turn, and logs a line
  whenever it stops something.
- README: the Install section states the manual setup the plugin relies on
  (the `tailscale` CLI and a running `tailscaled`), which the marketplace
  records separately from installation (review #17999).

- Tests: `tests/output-cap.test.mjs` — the budgets, every stream the service
  declares is a bounded collector wired to its own Process and probe key, no
  handler reads the engine's unbounded buffer, the login buffers, and the
  ledger. `tests/deadline.test.mjs` — the poll watchdog's verdict table and
  its wiring.

### v0.7.11

- The chip no longer flips to "Disconnected" when `tailscale status --json`
  exits cleanly with no output (PR #1 by Jdwoodson). `onExited` can fire
  before the stdout collector delivers, and the old handler parsed the empty
  buffer as "not running". An empty run now keeps the last sample and re-polls
  after 600 ms. The re-poll is capped at three empty runs in a row, so a CLI
  that stays silent is still reported as disconnected instead of holding a
  stale "Connected" for good. The kept run is still recorded in the probe
  ledger (`statusExit`, `failures`).

### v0.7.10

- Every one-shot command now runs under a hard deadline (`Probe.js`,
  `timeout -k 1`; marketplace review #16029 on a sibling plugin). Every
  `tailscale` call ran bare behind a `.running` guard, `refreshing` gated the
  open-poll on the status run finishing, and `busy` (the toggle) summed
  twelve `.running` flags, so a CLI hung on a daemon that was not answering
  kept the panel from refreshing until the shell restarted — the 15 s
  pollWatchdog reaped only three of the probes. A stalled run is TERM'd then
  KILL'd with its descendants, exits 124/137, its partial output is rejected
  by the parsers, and the next tick retries. Deadlines: 2 s for
  `which tailscale`, the receive-service check and `id`; 3 s for
  `debug prefs`, `exit-node list`, `switch --list` and `exit-node suggest`;
  5 s for `status --json`, the tick that also runs while tailscaled is still
  coming up after boot; 8 s for writes (`tailscale down`, `tailscale set`,
  `systemctl enable|disable --now`); 30 s for `tailscale switch`; 2 min for
  `tailscale up` (no timeout of its own; it waits for the browser login the
  plugin opened) and for the pkexec operator prompt. Read deadlines were
  sized from three timed runs of each command with tailscaled running — all
  1–9 ms.
- A run that hit its deadline now says so under the hero ("Status hit its
  5 s limit") instead of leaving the panel looking merely disconnected; the
  line clears on the next clean run. Exit codes, failures, deadline hits and
  the deadlines are in `status` under `probe`; the line itself in
  `status.lastError`.
- Tests: `tests/deadline.test.mjs` — wrapper shape, a stalled helper killed
  with its descendants, partial output rejected by the parsers, every real
  read command inside its deadline, no bare command left in any QML file,
  and the exit codes reaching `status.probe`.

## Development

```sh
node --test tests/                # model tests + probe deadline tests + output budget tests (real captured CLI output)
qmllint -I /usr/share/omarchy/shell Panel.qml Service.qml BoundedStdio.qml
omarchy plugin validate .
```

Deploy to `~/.config/omarchy/plugins/gdeyoung.tailfin/` then
`omarchy restart shell`.
