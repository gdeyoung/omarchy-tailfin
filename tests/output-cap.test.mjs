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
//      ends a TERM-ignoring command and its descendants about a second later.
// The collector itself is exercised with the engine (scratch shell and the
// live bar), not here.
// Run: node --test tests/output-cap.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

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
      "prefSetProcess", "prefsProcess", "receiveStateProcess", "statusProcess", "suggestProcess",
      "switchProcess", "userIdProcess"],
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

test("BoundedStdio: watches the stream while the run is going, resets per run, hands over the whole stream once", () => {
  assert.match(collectorQml, /^StdioCollector \{/m);
  assert.match(collectorQml, /\n {2}waitForEnd: false\n/, "the buffer must update as chunks arrive");
  assert.match(collectorQml, /if \(!overBudget && text\.length > maxChars\) \{\n {6}overBudget = true\n {6}budgetExceeded\(\)/);
  // a new run starts clean, and a run that printed nothing hands over ""
  assert.match(collectorQml, /on_ProcRunningChanged: if \(_procRunning\) \{\n {4}output = ""\n {4}overBudget = false/);
  assert.match(collectorQml, /onStreamFinished: output = overBudget \|\| !_sawData \? "" : text/);
  assert.match(collectorQml, /property int maxChars: Probe\.MAX_CHARS\.default/);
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
