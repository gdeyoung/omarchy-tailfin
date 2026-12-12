#!/usr/bin/env node
// output-cap.test.mjs — every process output stream has a budget (v0.7.12).
//
// Marketplace review #16201 (tailfin v0.7.10, Medium): "Service.qml collects
// complete process output before parsing or truncating. The deadlines bound
// runtime alone, so a large tailnet response can exhaust memory or stall the
// shell. Bound both streams before collection and keep IPC diagnostics
// bounded." These tests pin the fix:
//   1. the budgets exist, are whole numbers with the documented ordering,
//   2. every stream a Process declares is a BoundedStdio wired to its own
//      Process and probe key, or a SplitParser carrying the output-bounded
//      marker — no unfixed unit remains,
//   3. no handler reads the engine's own buffer: it still holds the previous
//      run's stream until new data arrives; handlers read `output`,
//   4. an over-budget run is a failure that says why, and status() reports it,
//   5. the `tailscale up` buffers grow through Model.appendBounded and
//      nothing else, and lastError never takes raw process output,
//   6. the stop abortRun relies on is real: SIGTERM to the timeout wrapper
//      ends a TERM-ignoring command and its descendants about a second later,
//   7. (v0.8.0, review #18018) the cap sits before the buffer: the collector
//      is a streaming parser that retains at most the budget per stream and
//      counts what it drops.
// The collector's arithmetic is Model.capStream, tested here; an opt-in test
// runs the real component under a headless quickshell when one is installed.
// Run: node --test tests/output-cap.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const Model = require(path.join(root, "Model.js"));

// Probe.js is a QML JS library, not an ES module: evaluate it the way the QML
// engine does (see tests/deadline.test.mjs).
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

const serviceQml = readFileSync(path.join(root, "Service.qml"), "utf8");
const collectorQml = readFileSync(path.join(root, "BoundedStdio.qml"), "utf8");
const lines = serviceQml.split("\n");

// --- an opt-in engine for the collector -------------------------------------------
// BoundedStdio's cap is arithmetic (tested below), but the finding it answers
// (#18018) is about what the engine holds. When quickshell is installed the
// real component runs here, headless, against a process that prints far past
// its budget. Set TAILFIN_ENGINE_TESTS=0 to skip, QUICKSHELL_BIN to choose.
const quickshell = process.env.QUICKSHELL_BIN
  || ["quickshell", "/usr/sbin/quickshell", "/usr/bin/quickshell"].find((c) => {
    if (c.includes("/")) return existsSync(c);
    const r = spawnSync(c, ["--version"], { encoding: "utf8", timeout: 5000 });
    return r.status === 0;
  });
const engine = {
  reason: process.env.TAILFIN_ENGINE_TESTS === "0" ? "disabled by TAILFIN_ENGINE_TESTS=0"
    : quickshell ? false : "quickshell is not installed",
  // `body` is the ShellRoot's content; returns the engine's whole output.
  run(body) {
    const dir = mkdtempSync(path.join(tmpdir(), "tailfin-engine-"));
    const file = path.join(dir, "shell.qml");
    writeFileSync(file, [
      "import QtQuick",
      "import Quickshell",
      "import Quickshell.Io",
      `import "${pathToFileURL(path.join(root, "Probe.js")).href}" as Probe`,
      `import "${pathToFileURL(root).href}" as Plugin`,
      "ShellRoot {",
      "  id: root",
      "  property int signals: 0",
      "  property int step: 0",
      body,
      "}",
    ].join("\n"));
    try {
      const r = spawnSync(quickshell, ["--no-duplicate", "-p", file], {
        encoding: "utf8", timeout: 20000,
        env: { ...process.env, QT_QPA_PLATFORM: "offscreen" },
      });
      assert.equal(r.error, undefined, String(r.error));
      return r.stdout + r.stderr;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
};

// --- the budgets -----------------------------------------------------------------
test("Probe.MAX_CHARS: whole positive numbers in the documented order", () => {
  for (const [key, n] of Object.entries(Probe.MAX_CHARS)) {
    assert.ok(Number.isInteger(n) && n > 0, `${key}: ${n} is not a positive whole number`);
  }
  for (const key of ["status", "default", "stderr", "login", "userId"]) {
    assert.ok(key in Probe.MAX_CHARS, `Probe.MAX_CHARS.${key} is missing`);
  }
  // `status --json` is about 1.5 kB per peer: room for a few thousand peers.
  assert.ok(Probe.MAX_CHARS.status >= 4 * 1024 * 1024, "status budget is too small for a large tailnet");
  // stderr and the login buffers are diagnostics, never parsed: they stay small.
  assert.ok(Probe.MAX_CHARS.stderr <= 256 * 1024, "stderr budget is too large for diagnostics");
  assert.ok(Probe.MAX_CHARS.login <= 256 * 1024, "login budget is too large for diagnostics");
  assert.ok(Probe.MAX_CHARS.userId <= 1024, "`id -un` is one short line");
  assert.ok(Probe.MAX_CHARS.status > Probe.MAX_CHARS.default, "status is the largest JSON stream");
  assert.ok(Probe.MAX_CHARS.default > Probe.MAX_CHARS.stderr);
  assert.ok(Probe.MAX_CHARS.stderr > Probe.MAX_CHARS.userId);
});

// --- every stream is bounded ------------------------------------------------------
test("every stdout/stderr the service declares is a BoundedStdio wired to its own Process and probe key", () => {
  const declared = [...serviceQml.matchAll(/^ {4}(stdout|stderr): (\w+) \{/gm)];
  const bounded = [...serviceQml.matchAll(
    /^ {4}(stdout|stderr): BoundedStdio \{\n {6}id: (\w+)\n {6}proc: (\w+)\n {6}maxChars: Probe\.MAX_CHARS\.(\w+)\n {6}onBudgetExceeded: root\.abortRun\((\w+), "(\w+)"\)\n {4}\}\n/gm)];
  // line-splitting parsers are allowed only with the marker that says where
  // their output is bounded instead
  const parsers = declared.filter((m) => m[2] !== "BoundedStdio");
  for (const p of parsers) {
    assert.equal(p[2], "SplitParser", `${p[2]} is not a bounded collector`);
    const at = lines.findIndex((l) => l.startsWith(p[0]));
    assert.ok(at >= 0 && lines.slice(Math.max(0, at - 3), at).some((l) => l.includes("// output-bounded:")),
      `SplitParser near line ${at + 1} has no output-bounded marker`);
    assert.match(lines[at], /splitMarker: ""/, "a line-splitting parser makes the engine hold an unbounded partial line");
  }
  assert.equal(bounded.length + parsers.length, declared.length, "some stream declaration is neither bounded nor marked");

  const owners = new Set();
  for (const m of bounded) {
    const [, stream, id, proc, cap, abortProc, which] = m;
    assert.equal(proc, abortProc, `${id}: stops a different Process than it belongs to`);
    // the enclosing `Process { id: … }` is the one it is wired to
    const owner = [...serviceQml.slice(0, m.index).matchAll(/^ {2}Process \{\n {4}id: (\w+)\n/gm)].pop();
    assert.ok(owner, `${id}: no enclosing Process`);
    assert.equal(owner[1], proc, `${id} is declared inside ${owner[1]} but wired to ${proc}`);
    owners.add(owner[1]);
    assert.ok(which in Probe.DEADLINE_MS, `${id}: "${which}" is not a probe key`);
    assert.ok(cap in Probe.MAX_CHARS, `${id}: Probe.MAX_CHARS.${cap} does not exist`);
    if (stream === "stderr") assert.equal(cap, "stderr", `${id}: stderr has the wrong budget`);
    else if (id === "statusStdout") assert.equal(cap, "status");
    else if (id === "userIdStdout") assert.equal(cap, "userId");
    else assert.equal(cap, "default", `${id}: unexpected budget ${cap}`);
  }
  assert.deepEqual(
    [...owners].sort(),
    ["accountsProcess", "actionProcess", "exitNodeProcess", "mullvadExitNodesProcess", "operatorProcess",
      "prefSetProcess", "prefsProcess", "receiveStateProcess", "renameProcess", "statusProcess",
      "suggestProcess", "switchProcess", "userIdProcess"],
    "the set of Processes that collect output changed: wire the new one the same way, or update this list");
  assert.doesNotMatch(serviceQml, /waitForEnd: true/, "waitForEnd hides the stream until it has ended");
});

test("handlers read the bounded `output`, never the engine's buffer", () => {
  // `text` is read-only, grows with the stream, and still shows the previous
  // run after a run that printed nothing.
  assert.doesNotMatch(serviceQml, /\w+(Stdout|Stderr|Out)\.text\b/);
  assert.match(serviceQml, /^ {4}stdout: BoundedStdio \{[^}]*id: receiveStateOut/m);
  assert.match(serviceQml, /root\.receiveActive = receiveStateOut\.output\.trim\(\) === "active"/);
  assert.match(serviceQml, /root\.operatorUserRaw = userIdStdout\.output\.trim\(\)/);
});

test("BoundedStdio: a streaming parser that resets per run and hands over the whole stream", () => {
  // v0.8.0, review #18018: the engine's StdioCollector keeps every byte it
  // reads, so the component may not be one. It is a SplitParser with no
  // split marker: each chunk is handed over as it arrives, the engine holds
  // nothing, and the cap is applied in the component.
  const code = collectorQml.replace(/^ *\/\/.*$/gm, "");
  assert.match(collectorQml, /^SplitParser \{/m);
  assert.match(collectorQml, /^ {2}splitMarker: ""$/m, "a split marker makes the engine hold a partial segment");
  assert.doesNotMatch(code, /StdioCollector/, "the engine's collector buffers the whole stream");
  assert.doesNotMatch(collectorQml, /waitForEnd/, "waitForEnd is a StdioCollector property");
  // A new run starts clean, hung on the Process's own `started` signal: the
  // engine notifies `running` only after `exited` (checked under the engine),
  // so a binding on it misses a run that is started from an exit handler.
  assert.match(collectorQml, /function reset\(\) \{\n {4}overBudget = false\n {4}droppedChars = 0\n {4}_kept = ""\n {2}\}/);
  assert.match(collectorQml, /property Connections _starts: Connections \{\n {4}target: root\.proc\n {4}function onStarted\(\) \{ root\.reset\(\) \}\n {2}\}/);
  assert.doesNotMatch(code, /_procRunning/, "a reset keyed on the `running` binding is back");
  // the first chunk past the budget raises the signal, once
  assert.match(collectorQml, /if \(kept\.over && !overBudget\) \{\n {6}overBudget = true\n {6}budgetExceeded\(\)/);
  // what is retained is the stream; an over-budget stream is never handed over
  assert.match(collectorQml, /property string output: overBudget \? "" : _kept/);
  assert.match(collectorQml, /property int maxChars: Probe\.MAX_CHARS\.default/);
});

// --- the cap, review #18018 -------------------------------------------------------

test("BoundedStdio: retains at most the configured budget, per stream, and counts what it drops", () => {
  // The arithmetic is Model.capStream — pure JS, so it is tested here and
  // the collector calls the same function.
  assert.equal(typeof Model.capStream, "function");
  let seed = 20261212;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let trial = 0; trial < 300; trial++) {
    const maxChars = 1 + Math.floor(rand() * 64);
    let kept = "";
    let dropped = 0;
    let total = 0;
    let over = false;
    const chunks = 1 + Math.floor(rand() * 12);
    for (let i = 0; i < chunks; i++) {
      const chunk = String.fromCharCode(97 + (trial % 26)).repeat(Math.floor(rand() * 40));
      total += chunk.length;
      const r = Model.capStream(kept, chunk, maxChars);
      kept = r.text;
      dropped += r.dropped;
      over = over || r.over;
      assert.ok(kept.length <= maxChars, `trial ${trial}: retained ${kept.length} past the budget ${maxChars}`);
    }
    // exactly the budget's worth is kept, no matter how the burst was chunked
    assert.equal(kept.length, Math.min(total, maxChars), `trial ${trial}: kept ${kept.length}`);
    assert.equal(dropped, Math.max(0, total - maxChars), `trial ${trial}: dropped ${dropped}`);
    assert.equal(over, total > maxChars, `trial ${trial}: over`);
  }
  // the boundary: landing exactly on the budget is not over it
  assert.deepEqual(Model.capStream("abc", "defg", 7), { text: "abcdefg", over: false, dropped: 0 });
  assert.deepEqual(Model.capStream("abcdefg", "h", 7), { text: "abcdefg", over: true, dropped: 1 });
  assert.deepEqual(Model.capStream("", "x".repeat(11), 10), { text: "x".repeat(10), over: true, dropped: 1 });
  assert.deepEqual(Model.capStream(undefined, undefined, 10), { text: "", over: false, dropped: 0 });

  // The collector caps through it, before anything is retained, and reports
  // the drop to the ledger.
  assert.match(collectorQml, /var kept = Model\.capStream\(_kept, data, maxChars\)\n {4}_kept = kept\.text\n {4}droppedChars \+= kept\.dropped/);
  assert.match(collectorQml, /Probe\.noteDropped\(kept\.dropped\)/);
  assert.match(collectorQml, /property int droppedChars: 0/);
  // The one running sum in the component is the dropped count: no other
  // string grows with the stream.
  assert.deepEqual([...collectorQml.matchAll(/^ *(\w+) \+= .*$/gm)].map((m) => m[1]), ["droppedChars"]);
  // The ledger is shared with the service: status() reports what was dropped.
  assert.match(serviceQml, /overBudgetDroppedChars: Probe\.droppedChars\(\)/);
  // Every stream is capped on its own: a Process that collects stderr gives
  // it its own budget rather than sharing stdout's.
  const perProcess = new Map();
  for (const m of serviceQml.matchAll(/^ {4}(stdout|stderr): BoundedStdio \{[^}]*maxChars: Probe\.MAX_CHARS\.(\w+)/gm)) {
    const owner = [...serviceQml.slice(0, m.index).matchAll(/^ {2}Process \{\n {4}id: (\w+)\n/gm)].pop()[1];
    perProcess.set(owner, (perProcess.get(owner) || new Set()).add(m[1] + ":" + m[2]));
  }
  for (const [owner, streams] of perProcess) {
    const names = [...streams].map((s) => s.split(":")[0]);
    assert.equal(new Set(names).size, names.length, `${owner}: two collectors share a stream`);
  }
});

test("Probe.noteDropped: counts what the streams dropped, never negative, and never resets", () => {
  const before = Probe.droppedChars();
  Probe.noteDropped(0);
  Probe.noteDropped(-5);
  assert.equal(Probe.droppedChars(), before, "nothing real was dropped");
  Probe.noteDropped(7);
  Probe.noteDropped(11);
  assert.equal(Probe.droppedChars(), before + 18);
});

test("BoundedStdio under the engine: a 200 kB burst leaves the budget retained and the rest counted", { skip: engine.reason }, () => {
  const out = engine.run(`
  Process {
    id: p
    command: ["/bin/sh", "-c", "yes | head -c 200000; echo warn >&2"]
    stdout: Plugin.BoundedStdio { id: cOut; proc: p; maxChars: 1000; onBudgetExceeded: root.signals += 1 }
    stderr: Plugin.BoundedStdio { id: cErr; proc: p; maxChars: 1000; onBudgetExceeded: root.signals += 1 }
    onExited: function(code) {
      print("RESULT case=" + root.step + " out=" + cOut.output.length + " held=" + cOut._kept.length
        + " dropped=" + cOut.droppedChars + " over=" + cOut.overBudget + " signals=" + root.signals
        + " err=" + JSON.stringify(cErr.output) + " errHeld=" + cErr._kept.length + " ledger=" + Probe.droppedChars())
      if (root.step === 0) {
        root.step = 1
        p.command = ["/bin/sh", "-c", "printf hello-world"]
        p.running = true
      } else Qt.quit()
    }
  }
  Component.onCompleted: p.running = true`);
  // case 0: stdout 200 kB over a 1 kB budget — the collector holds exactly the
  // budget, the stop is asked for once, and the stream is discarded; stderr
  // ("warn" and echo's newline) stays within its own budget and is handed
  // over whole.
  assert.match(out, /RESULT case=0 out=0 held=1000 dropped=199000 over=true signals=1 err="warn\\n" errHeld=5 ledger=199000/, out);
  // case 1: the same collector, a new run under budget: clean, whole, and the
  // ledger keeps what the last run dropped.
  assert.match(out, /RESULT case=1 out=11 held=11 dropped=0 over=false signals=1 err="" errHeld=0 ledger=199000/, out);
});

// --- the ledger -------------------------------------------------------------------
test("an over-budget run is stopped through the wrapper, counted as a failure, and says why", () => {
  const at = serviceQml.indexOf("function abortRun(");
  assert.ok(at >= 0, "no abortRun");
  const abort = serviceQml.slice(at, serviceQml.indexOf("\n  }\n", at));
  assert.match(abort, /if \(_overBudget\[which\]\) return/, "two streams over budget must not stop the run twice");
  assert.match(abort, /_overBudget\[which\] = true/);
  // SIGTERM to the timeout wrapper: it forwards the signal to the command's
  // whole process group and SIGKILLs it a second later.
  assert.match(abort, /Quickshell\.execDetached\(\["\/usr\/bin\/kill", "-TERM", String\(proc\.processId\)\]\)/);
  assert.doesNotMatch(abort, /\.running = false/, "stopping the Process KILLs the wrapper alone and orphans the command");

  const at2 = serviceQml.indexOf("function noteProbeExit(");
  const note = serviceQml.slice(at2, serviceQml.indexOf("\n  }\n", at2));
  assert.match(note, /var overBudget = root\._overBudget\[which\] === true/);
  assert.match(note, /if \(overBudget\) delete root\._overBudget\[which\]/);
  // whatever the exit code: a burst that finished just past the budget is no success
  assert.match(note, /if \(code !== 0 \|\| overBudget\) root\.probeFailures\+\+/);
  assert.match(note, /root\.probeOverBudgets\+\+/);
  assert.match(note, /" printed more than its output budget and was stopped"/);
  assert.match(serviceQml, /property int probeOverBudgets: 0/);
  assert.match(serviceQml, /overBudgets: root\.probeOverBudgets/);
  assert.match(serviceQml, /maxChars: Probe\.MAX_CHARS/);
});

// --- diagnostics ------------------------------------------------------------------
test("Model.appendBounded: keeps up to the budget and drops the chunk that would cross it", () => {
  assert.deepEqual(Model.appendBounded("", "abc", 10), { text: "abc", over: false });
  assert.deepEqual(Model.appendBounded("abc", "defghij", 10), { text: "abcdefghij", over: false });
  assert.deepEqual(Model.appendBounded("abcdefghij", "k", 10), { text: "abcdefghij", over: true });
  // a first arrival larger than the whole budget is dropped whole — never parsed
  assert.deepEqual(Model.appendBounded("", "x".repeat(11), 10), { text: "", over: true });
  // stable once the budget is gone
  const after = Model.appendBounded("abcdefghij", "k\n", 10);
  assert.deepEqual(Model.appendBounded(after.text, "l\n", 10), { text: "abcdefghij", over: true });
  assert.deepEqual(Model.appendBounded(undefined, undefined, 10), { text: "", over: false });
});

test("the tailscale up buffers grow only through Model.appendBounded, and a login past its budget is stopped", () => {
  assert.match(serviceQml, /var kept = Model\.appendBounded\(isError \? _loginError : _loginOutput, text \+ "\\n", Probe\.MAX_CHARS\.login\)/);
  assert.match(serviceQml, /if \(isError\) _loginError = kept\.text\n {4}else _loginOutput = kept\.text/);
  assert.match(serviceQml, /if \(kept\.over\) \{\n {6}abortRun\(loginProcess, "login"\)/);
  assert.doesNotMatch(serviceQml, /_login(?:Output|Error) \+=/, "an unbounded append is back");
});

test("lastError takes no raw process output: everything that crosses IPC is elided", () => {
  for (const [i, line] of lines.entries()) {
    if (/\blastError = /.test(line) && /\b(stderr|stdout|combined)\b/.test(line)) {
      assert.match(line, /elideStatus\(/, `line ${i + 1} puts raw process output in lastError`);
    }
  }
  assert.match(serviceQml, /return value\.length > 140 \? value\.substring\(0, 137\) \+ "…" : value/);
});

// --- the stop abortRun relies on ---------------------------------------------------
test("SIGTERM to the timeout wrapper ends a TERM-ignoring command and its child about a second later", async () => {
  const marker = `tailfin-output-cap-test-${process.pid}`;
  const script = `trap "" TERM; sleep 60 & echo $!; wait`;
  const t0 = Date.now();
  const p = spawn("/usr/bin/timeout", ["-k", "1", "30", "/bin/bash", "-c", script, "bash", marker]);
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  let child = 0;
  try {
    // the command has started once it has printed its child's pid
    for (let i = 0; i < 100 && !/^\d+$/m.test(out); i++) await new Promise((r) => setTimeout(r, 20));
    child = Number(out.trim().split("\n")[0]);
    assert.ok(Number.isInteger(child) && child > 0, `no child pid in ${JSON.stringify(out)}`);
    assert.ok(alive(p.pid) && alive(child));
    const exited = new Promise((resolve) => p.on("exit", (code, signal) => resolve({ code, signal })));
    p.kill("SIGTERM");
    const { signal } = await exited;
    const ms = Date.now() - t0;
    // the wrapper's kill-after takes the whole group, itself included
    assert.equal(signal, "SIGKILL", `wrapper exited with ${signal}`);
    assert.ok(ms < 5000, `the stop took ${ms} ms`);
    for (let i = 0; i < 50 && alive(child); i++) await new Promise((r) => setTimeout(r, 20));
    assert.ok(!alive(child), `the TERM-ignoring command ${child} outlived the stop`);
  } finally {
    for (const pid of [p.pid, child]) {
      if (pid && alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ } }
    }
  }
});
