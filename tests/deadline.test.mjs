#!/usr/bin/env node
// deadline.test.mjs — every one-shot command has a hard deadline (v0.7.10).
//
// Marketplace review (#16029, on a sibling plugin) blocked a plugin whose
// "recurring probe processes have no hard deadline, output cap, or timeout
// cleanup. A stalled local helper leaves that probe permanently running; the
// refresh guards then prevent recovery." The same shape was here: every
// `tailscale` call ran bare behind a `.running` guard, `refreshing` gated the
// open-poll on the status run finishing, and `busy` (the toggle) summed the
// `.running` flags of twelve processes — one CLI hung on a daemon that was
// not answering kept all of that stuck until the shell restarted. The 15 s
// pollWatchdog only reaped three of the probes. These tests pin the fix:
//   1. the service starts no one-shot command without timeout(1) in front of it,
//   2. a stalled helper is TERM'd at its deadline and KILL'd a second later,
//      together with every descendant it spawned,
//   3. a run that hit its deadline never looks like a success (non-zero exit)
//      and its partial output is rejected by Model's parse guards,
//   4. the real read commands finish far inside their deadlines,
//   5. every Process notes its exit code, the busy flags come down on every
//      exit path, and status() carries the probe block,
//   6. the poll watchdog stops only the runs it was armed over (v0.7.12).
// No producer cap: there is none here — every command is the `tailscale` CLI
// (JSON, or the fixed-column exit-node table), `systemctl`, `which` or `id`.
// What a run may collect before it is stopped is bounded instead, per
// stream, since v0.7.12 (marketplace review #16201): see
// tests/output-cap.test.mjs and BoundedStdio.qml.
// Run: node --test tests/deadline.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TIMEOUT = "/usr/bin/timeout";
const require = createRequire(import.meta.url);
const Model = require(path.join(root, "Model.js"));
const qmlFiles = readdirSync(root).filter((f) => f.endsWith(".qml")).sort();

// Probe.js is a QML JS library (`.pragma library`), not an ES module: evaluate
// it the way the QML engine does — one shared, stateless scope.
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

// Probe.js is evaluated in its own realm, so its arrays carry another
// Array.prototype; copy them into this one before a strict deepEqual.
const argv = (a) => [...a];
const run = (argv_, timeout = 20_000) =>
  spawnSync(argv_[0], argv_.slice(1), { encoding: "utf8", timeout });

const withScript = (source, fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tailfin-deadline-"));
  const file = path.join(dir, "probe.sh");
  writeFileSync(file, source);
  try {
    return fn(file);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const serviceQml = readFileSync(path.join(root, "Service.qml"), "utf8");
const panelQml = readFileSync(path.join(root, "Panel.qml"), "utf8");

// The argv a `<id>.command = ` assignment site builds (the array literal past
// `Probe.wrap(<deadline>, `), with its brackets balanced through nested arrays
// and double-quoted strings. The commands here are plain string literals.
const balancedArray = (text, at) => {
  let depth = 0;
  let inString = false;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === "\\") i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === "[") depth++;
    else if (c === "]" && --depth === 0) return text.slice(at, i + 1);
  }
  throw new Error("unbalanced array literal at " + at);
};
const qmlCommand = (qml, site) => {
  const at = qml.indexOf(site);
  assert.ok(at >= 0, `${site} not found`);
  const rest = qml.slice(at + site.length);
  assert.ok(/^Probe\.wrap\(Probe\.DEADLINE_MS\.\w+, /.test(rest), `${site} is not wrapped by Probe.js`);
  const start = rest.indexOf("[");
  return argv(vm.runInNewContext(balancedArray(rest, start), {}));
};

// --- the command the service starts ---------------------------------------------
test("Probe.wrap: timeout(1) with --kill-after goes in front of the argv", () => {
  assert.deepEqual(argv(Probe.wrap(3000, ["tailscale", "status", "--json"])),
    [TIMEOUT, "-k", "1", "3", "tailscale", "status", "--json"]);
  // whole seconds, rounded up: a 2.5 s deadline must not shorten to 2
  assert.deepEqual(argv(Probe.wrap(2500, ["pkexec", "/usr/bin/tailscale", "set", "--operator=u"])),
    [TIMEOUT, "-k", "1", "3", "pkexec", "/usr/bin/tailscale", "set", "--operator=u"]);
});

test("Probe.script: /bin/bash, the script path, then the probe's own arguments", () => {
  // No plugin script today; the helper ships with Probe.js so a future one
  // gets the same wrapper.
  assert.deepEqual(argv(Probe.script(3000, "/p/probe.sh", ["arg"])),
    [TIMEOUT, "-k", "1", "3", "/bin/bash", "/p/probe.sh", "arg"]);
});

test("deadlines: whole seconds, at least 2 s; writes at least 5 s; the two commands that wait on a person far longer", () => {
  for (const [which, ms] of Object.entries(Probe.DEADLINE_MS)) {
    assert.ok(Number.isInteger(ms) && ms % 1000 === 0, `${which}: ${ms} is not whole seconds`);
    assert.ok(ms >= 2000, `${which}: ${ms} ms is under the 2 s floor`);
  }
  for (const key of ["action", "exitNode", "prefSet", "receiveSet", "rename"]) {
    assert.ok(Probe.DEADLINE_MS[key] >= 5000, `${key}: a write wants a generous deadline, got ${Probe.DEADLINE_MS[key]}`);
  }
  // `tailscale up` has no timeout of its own (blocks forever waiting for
  // Running) and pkexec shows a password prompt: a short deadline would cut
  // the user off mid-login / mid-typing, while a wedged one is the only way
  // `busy` could still stick for these two.
  for (const key of ["login", "operator"]) {
    assert.ok(Probe.DEADLINE_MS[key] >= 60_000, `${key}: needs a human-scale deadline, got ${Probe.DEADLINE_MS[key]}`);
  }
  assert.ok(Probe.DEADLINE_MS.switch >= 10_000, "tailscale switch: the new account may start its own login");
});

// --- the deadline itself --------------------------------------------------------
test("a stalled probe is terminated at its deadline, with every descendant, and reports failure", () => {
  const marker = `tailfin-deadline-test-${process.pid}`;
  withScript(
    `#!/bin/bash
# a helper that hangs, with a child of its own hanging alongside
exec -a ${marker} /usr/bin/sleep 30 &
wait
`, (file) => {
    const t0 = Date.now();
    const r = run(Probe.script(1000, file));
    const ms = Date.now() - t0;
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}: a stalled run must not look like a success`);
    assert.ok(ms >= 900 && ms < 5000, `deadline 1 s + 1 s grace, the run took ${ms} ms`);
    // The TERM lands on the whole process group. Allow a moment for the reap.
    let left = "";
    for (let i = 0; i < 20; i++) {
      left = spawnSync("/usr/bin/pgrep", ["-f", marker], { encoding: "utf8" }).stdout.trim();
      if (left === "") break;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
    assert.equal(left, "", `a descendant of the stalled probe survived: pid(s) ${left}`);
  });
});

test("a healthy probe passes through untouched: same output, exit 0", () => {
  withScript(`#!/bin/bash\necho '{\"BackendState\":\"Running\"}'\n`, (file) => {
    const r = run(Probe.script(3000, file));
    assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, `{"BackendState":"Running"}\n`);
    assert.equal(r.stderr, "");
  });
});

test("a run killed at its deadline leaves partial output, which Model's parse guards reject", () => {
  withScript(
    `#!/bin/bash
# half a JSON document, then a hang
printf '{"BackendState":"Run'
exec -a tailfin-deadline-partial-${process.pid} /usr/bin/sleep 30
`, (file) => {
    const r = run(Probe.script(1000, file));
    assert.equal(r.status, 124, `exit ${r.status} signal ${r.signal}`);
    assert.equal(r.stdout, `{"BackendState":"Run`, "the partial output reaches the collector, as it does live");
    assert.equal(Model.parseStatusPlus(r.stdout).ok, false, "parseStatusPlus must reject it (resetUnavailable runs instead)");
    assert.equal(Model.parsePrefs(r.stdout).ok, false, "parsePrefs must reject it (last-known prefs stay)");
    assert.deepEqual(Model.parseAccounts(r.stdout).accounts, [], "parseAccounts must yield no rows");
  });
});

// --- the real commands, started the way the service starts them -----------------
test("every real read command finishes well inside its deadline", async (t) => {
  // Each site is the assignment the service makes; the argv is the literal it
  // passes, run bare first — a command this environment cannot answer
  // (tailscale missing, tailscaled down, not the operator, no user bus, no
  // receive unit) is skipped, with the reason, rather than failed.
  const plan = [
    ["which", "whichProcess.command = ", "which"],
    ["status", "statusProcess.command = ", "status"],
    ["prefs", "prefsProcess.command = ", "prefs"],
    ["exitList", "mullvadExitNodesProcess.command = ", "exitList"],
    ["accounts", "accountsProcess.command = ", "accounts"],
    ["suggest", "suggestProcess.command = ", "suggest"],
    ["receive", "receiveStateProcess.command = ", "receive"],
    ["userId", "userIdProcess.command = ", "userId"],
  ];
  for (const [name, site, key] of plan) {
    await t.test(name, (t) => {
      const deadlineMs = Probe.DEADLINE_MS[key];
      assert.ok(Number.isInteger(deadlineMs) && deadlineMs > 0, `${name}: no deadline`);
      const bareArgv = qmlCommand(serviceQml, site);
      const bare = run(bareArgv);
      // spawnSync leaves status null and stderr undefined when the binary is missing.
      if (bare.error || bare.status !== 0) {
        const why = bare.error ? bare.error.code : `exit ${bare.status}: ${String(bare.stderr || bare.stdout || "").trim().slice(0, 160)}`;
        t.skip(`${name}: not runnable here (${why})`);
        return;
      }
      const t0 = Date.now();
      const r = run(Probe.wrap(deadlineMs, bareArgv));
      const ms = Date.now() - t0;
      assert.equal(r.status, 0, `${name}: exit ${r.status} signal ${r.signal}: ${r.stderr}`);
      // Byte equality with the bare run is not asserted: status --json carries
      // live counters that move between two runs.
      assert.ok(r.stdout.length > 0, `${name}: the wrapped run printed nothing`);
      assert.ok(ms * 5 < deadlineMs, `${name}: ${ms} ms against a ${deadlineMs} ms deadline (want >= 5x headroom)`);
      // The parsers accept the real payload the same way they do live.
      if (key === "status") assert.equal(Model.parseStatusPlus(r.stdout).ok, true, "parseStatusPlus rejects the live status");
      if (key === "prefs") assert.equal(Model.parsePrefs(r.stdout).ok, true, "parsePrefs rejects the live prefs");
      if (key === "accounts") assert.equal(Model.parseAccounts(r.stdout).accounts.length > 0, true, "parseAccounts finds no account");
      if (key === "exitList") assert.equal(Array.isArray(Model.parseExitNodeList(r.stdout)), true);
    });
  }
  // Writes and visible side effects are not run here; their deadlines are
  // pinned above (action, exitNode, prefSet, receiveSet, switch, login, operator).
});

// --- the service side -----------------------------------------------------------
test("no QML file starts a one-shot Process command without the deadline wrapper", () => {
  const bare = [];
  let withProcess = 0;
  for (const f of qmlFiles) {
    const qml = readFileSync(path.join(root, f), "utf8");
    if (!/\bProcess \{/.test(qml)) continue;
    withProcess += 1;
    // plain `import`, the form every stock plugin uses; Qt 6.12 rejects `.import`
    assert.ok(/^import "Probe\.js" as Probe$/m.test(qml), `${f}: starts processes but does not import Probe.js`);
    qml.split("\n").forEach((line, i) => {
      if (!/command(?::| =) /.test(line)) return;
      // `command: []` is the Process block's empty initial value, not a command.
      if (/command(?::| =) \[\s*\]/.test(line)) return;
      if (/\/\/ (long-lived|unwrapped):/.test(line)) return;   // an explicit, justified exception
      if (/command(?::| =) Probe\.(?:wrap|script)\(/.test(line)) return;
      bare.push(`${f}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(bare, [], "build every Process command through Probe.js; bare:\n  " + bare.join("\n  "));
  assert.equal(withProcess, 1, "expected Service.qml to be the one QML file with Process blocks");
});

// Every `  Process {` block at service scope, its id and body.
const processBlocks = (qml) => [...qml.matchAll(/\n {2}Process \{\n    id: (\w+)\n([\s\S]*?)\n {2}\}/g)]
  .map((m) => ({ id: m[1], body: m[2] }));

test("every Process records its exit code with the key it was wrapped under, and uses the formal parameter form", () => {
  const blocks = processBlocks(serviceQml);
  assert.equal(blocks.length, 16, "expected the sixteen service processes");
  const wrapped = [...serviceQml.matchAll(/(\w+)\.command = Probe\.wrap\(Probe\.DEADLINE_MS\.(\w+), /g)];
  // exitNodeProcess has two assignment sites (peer row, hostname row), so count processes, not sites.
  assert.equal(new Set(wrapped.map((m) => m[1])).size, 16, "every process gets its command through Probe.wrap");
  for (const [_, id, key] of wrapped) {
    const b = blocks.find((x) => x.id === id);
    assert.ok(b, `${id}.command is wrapped but its Process block was not found`);
    assert.ok(/^\s*onExited: function\(exitCode\) \{/m.test(b.body), `${id}: no onExited: function (exitCode)`);
    assert.match(b.body, new RegExp(`root\\.noteProbeExit\\("${key}", exitCode\\)`), `${id}: wrapped under "${key}" but does not note that key`);
  }
  assert.doesNotMatch(serviceQml, /onExited:\s*\{/, "onExited must declare its parameter: onExited: function (exitCode)");
  assert.doesNotMatch(serviceQml, /onExited: function \(\) /, "onExited must declare its parameter: onExited: function (exitCode)");
  for (const b of blocks) {
    assert.ok(/^\s*onExited: function\(exitCode\) \{/m.test(b.body), `${b.id}: no onExited: function (exitCode)`);
    assert.ok(/root\.noteProbeExit\("\w+", exitCode\)/.test(b.body), `${b.id}: does not note its exit code`);
  }
});

test("the busy flags come down in onExited, so a killed run re-arms every guard", () => {
  const blocks = processBlocks(serviceQml);
  const body = (id) => { const b = blocks.find((x) => x.id === id); assert.ok(b, `${id}: Process block not found`); return b.body; };
  // Flags set before the run, cleared on every exit path (a deadline kill included).
  assert.match(body("statusProcess"), /root\.refreshing = false/);
  assert.match(body("whichProcess"), /root\.refreshing = false/);
  assert.match(body("suggestProcess"), /root\.suggesting = false/);
  assert.match(body("toggleReceiveProcess"), /root\.receiveBusy = false/);
  assert.match(body("switchProcess"), /root\.switchingAccountId = ""/);
  assert.match(body("renameProcess"), /root\.renamingAccountId = ""/);
  assert.match(body("exitNodeProcess"), /root\.settingExitNodeId = ""/);
  // `running` clears on process death, so the `.running` guard that skipped a
  // busy probe lets the next tick through.
  for (const id of ["whichProcess", "statusProcess", "prefsProcess", "mullvadExitNodesProcess", "accountsProcess",
    "receiveStateProcess", "suggestProcess", "actionProcess", "loginProcess", "switchProcess",
    "renameProcess", "exitNodeProcess", "userIdProcess", "operatorProcess", "prefSetProcess"]) {
    assert.match(serviceQml, new RegExp(`\\b${id}\\.running\\b`), `${id}: no running guard`);
  }
  // The open-poll is gated on the status run finishing, which it now always does.
  assert.match(panelQml, /onTriggered: if \(!tailscale\.refreshing\) tailscale\.refresh\(\)/);
});

test("a run that hit its deadline is said so in lastError, which the panel shows", () => {
  assert.match(serviceQml, /function noteProbeExit\(which: string, code: int\) \{/);
  const at = serviceQml.indexOf("function noteProbeExit(");
  const fn = serviceQml.slice(at, serviceQml.indexOf("\n  }\n", at));
  assert.match(fn, /if \(code === 124 \|\| code === 137\)/);
  assert.match(fn, /root\.probeFailures\+\+/);
  assert.match(fn, /root\.probeDeadlines\+\+/);
  assert.match(fn, /" hit its " \+ Probe\.DEADLINE_MS\[which\] \/ 1000 \+ " s limit"/);
  // lastError is the line under the hero (visible whenever set).
  assert.match(panelQml, /visible: tailscale\.actionStatus !== "" \|\| tailscale\.lastError !== ""/);
  assert.match(panelQml, /text: tailscale\.actionStatus !== "" \? tailscale\.actionStatus : tailscale\.lastError/);
});

test("status() carries the probe block: exit codes, failures, deadlines, deadlineMs", () => {
  for (const key of Object.keys(Probe.DEADLINE_MS)) {
    assert.match(serviceQml, new RegExp(`property int ${key}ProbeExit: -1`), `probe block: no ${key}ProbeExit property`);
    assert.match(serviceQml, new RegExp(`${key}Exit: root\\.${key}ProbeExit`), `probe block: ${key}Exit missing`);
  }
  assert.match(serviceQml, /property int probeFailures: 0/);
  assert.match(serviceQml, /property int probeDeadlines: 0/);
  assert.match(serviceQml, /failures: root\.probeFailures/);
  assert.match(serviceQml, /deadlines: root\.probeDeadlines/);
  assert.match(serviceQml, /deadlineMs: Probe\.DEADLINE_MS/);
  // Panel.qml owns the IPC target and passes the service's block through.
  assert.match(panelQml, /ipcTarget: "gdeyoung\.tailfin"/);
  assert.match(panelQml, /probe: tailscale\.probeStatus\(\)/);
  // and the line the panel shows, so a live check can read the notice back
  assert.match(panelQml, /lastError: tailscale\.lastError/);
});

// --- the poll watchdog (v0.7.12) -------------------------------------------------
test("Probe.watchdogVerdict: a poll is stopped only if it is the launch the watchdog was armed over", () => {
  assert.equal(Probe.watchdogVerdict(4, 4, true), "stop", "launched before the arming and still going: it has had its 15 s");
  assert.equal(Probe.watchdogVerdict(4, 5, true), "watch", "launched after the arming: not this watchdog's run");
  assert.equal(Probe.watchdogVerdict(4, 4, false), "idle");
  assert.equal(Probe.watchdogVerdict(4, 5, false), "idle", "a later run that already finished needs nothing");
  assert.equal(Probe.watchdogVerdict(-1, 0, true), "watch", "never armed for this poll: watch it");
});

test("pollWatchdog stops only the runs it was armed over, and watches a later run in its own turn", () => {
  const polled = [["statusProcess", "status"], ["mullvadExitNodesProcess", "exitList"], ["accountsProcess", "accounts"]];
  for (const [proc, key] of polled) {
    // every launch is counted, so the watchdog can tell one run from the next
    assert.match(serviceQml, new RegExp(`root\\.${key}LaunchGen \\+= 1\\n\\s+${proc}\\.running = true`), `${proc}: its launch is not counted`);
    assert.equal(serviceQml.split(`${proc}.running = true`).length - 1, 1, `${proc}: expected one launch site`);
    assert.match(serviceQml, new RegExp(`property int ${key}LaunchGen: 0`));
    assert.match(serviceQml, new RegExp(`property int ${key}WatchGen: -1`));
  }
  const armAt = serviceQml.indexOf("function armPollWatchdog(");
  assert.ok(armAt >= 0, "no armPollWatchdog");
  const arm = serviceQml.slice(armAt, serviceQml.indexOf("\n  }\n", armAt));
  for (const [_, key] of polled) {
    assert.match(arm, new RegExp(`^\\s+${key}WatchGen = ${key}LaunchGen$`, "m"), `armPollWatchdog: does not record the ${key} launch`);
  }
  assert.match(arm, /pollWatchdog\.start\(\)/);
  assert.match(serviceQml, /if \(launched && !pollWatchdog\.running\) root\.armPollWatchdog\(\)/);
  // The trigger asks the verdict for each poll, and stops nothing on a bare `.running`.
  const at = serviceQml.indexOf("id: pollWatchdog");
  assert.ok(at >= 0, "no pollWatchdog");
  const trigger = serviceQml.slice(at, serviceQml.indexOf("\n  }\n", at));
  for (const [proc, key] of polled) {
    assert.match(trigger, new RegExp(`Probe\\.watchdogVerdict\\(root\\.${key}WatchGen, root\\.${key}LaunchGen, ${proc}\\.running\\)`), `${proc}: the watchdog does not ask whether this run is its own`);
    assert.match(trigger, new RegExp(`verdict === "stop"[\\s\\S]*?console\\.warn\\("tailscale", "[^"]*"\\)\\n\\s+${proc}\\.running = false`), `${proc}: a stop is not logged and performed`);
    assert.match(trigger, new RegExp(`root\\.${key}WatchGen = root\\.${key}LaunchGen\\n\\s+again = true`), `${proc}: a later run is not watched in its own turn`);
  }
  assert.doesNotMatch(trigger, /if \(\w+\.running\) \w+\.running = false/, "the watchdog must not stop whatever happens to be running");
  assert.match(trigger, /if \(again\) pollWatchdog\.start\(\)/);
});
