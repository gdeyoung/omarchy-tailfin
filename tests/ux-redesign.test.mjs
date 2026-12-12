#!/usr/bin/env node
// ux-redesign.test.mjs — the exit-node radio idiom (T1) and the inline
// connection rename (T2), v0.8.0.
//
// Spec: ~/.hermes/cache/scratch/omarchy-upgrade-20261212/ux/sweep-<...>.md,
// section 1 (tailfin). P1: exit-node choice was drawn as on/off switches, only
// the left 55 % of a row was clickable, and a failed `tailscale set
// --exit-node` was shown on no tab but Connection. P2: the connection could not
// be renamed in the panel, and the only row that could host it was hidden with
// one profile. These tests pin the fix:
//   1. Model.renamePlan / shellQuote / accountSubLabel — the pure half of the
//      stock 4.6 rename, unit-tested without QML and run against a stub
//      `tailscale` so the quoting is proven, not assumed;
//   2. T1: no ToggleSwitch on an exit-node row, radio glyphs + accent stripe,
//      the whole row is the target, the active row is inert, the banner's
//      Disconnect button, and a StatusLine on the Exit Nodes tab;
//   3. T1: choosing a node is a pick-one action in the service too — the
//      Mullvad rows and the IPC verb keep their switch semantics;
//   4. T2: the CONNECTION block (one profile or more), the pen, the editing
//      contract (Enter / Esc / blur), Shift+R, and the blocked key catcher;
//   5. T2: the rename process — Probe-wrapped, bounded, guarded against the
//      switch and exit-node processes, and reporting like a preference change;
//   6. what must not move: keys 1-4, the `tab(name)` IPC verb, the Mullvad
//      region rows (deferred by the spec), and the release pins.
// Run: node --test tests/ux-redesign.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const require = createRequire(import.meta.url);
const Model = require(path.join(root, "Model.js"));

const panelQml = readFileSync(path.join(root, "Panel.qml"), "utf8");
const serviceQml = readFileSync(path.join(root, "Service.qml"), "utf8");
const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const readme = readFileSync(path.join(root, "README.md"), "utf8");

// Probe.js is a QML JS library (`.pragma library`), not an ES module.
const Probe = vm.createContext({});
vm.runInContext(
  readFileSync(path.join(root, "Probe.js"), "utf8").replace(/^\.pragma library\s*$/m, ""),
  Probe, { filename: "Probe.js" });

// `component X: T { … }` at the panel's top level, up to the next component.
const component = (qml, name) => {
  const at = qml.indexOf(`component ${name}:`);
  assert.ok(at >= 0, `Panel.qml declares no component ${name}`);
  const next = qml.indexOf("\n  component ", at + 1);
  return qml.slice(at, next === -1 ? qml.length : next);
};

// `function name(…) { … }` at the service's top level.
const fn = (qml, name) => {
  const at = qml.indexOf(`function ${name}(`);
  assert.ok(at >= 0, `Service.qml declares no function ${name}`);
  return qml.slice(at, qml.indexOf("\n  }\n", at));
};

// A named object's body: from its opening line to the line that closes it at
// the same indentation.
const block = (qml, id) => {
  const at = qml.indexOf(`id: ${id}\n`);
  assert.ok(at >= 0, `no id: ${id}`);
  // `at` sits on the id line; the opening line (`Column {`) is the one above it
  const idLine = qml.lastIndexOf("\n", at - 1) + 1;
  const open = qml.lastIndexOf("\n", idLine - 2) + 1;
  const indent = /^ */.exec(qml.slice(open))[0].length;
  const close = qml.indexOf("\n" + " ".repeat(indent) + "}\n", at);
  assert.ok(close >= 0, `id: ${id} does not close`);
  return qml.slice(open, close);
};

// A service `Process { id: … }`, whole — its `id` line sits one level under
// the opening line, so `block` would stop at the first stream it declares.
const processBlock = (qml, id) => {
  const open = qml.indexOf(`\n  Process {\n    id: ${id}\n`);
  assert.ok(open >= 0, `Service.qml declares no Process ${id}`);
  const close = qml.indexOf("\n  }\n", open + 1);
  assert.ok(close >= 0, `Process ${id} does not close`);
  return qml.slice(open, close);
};

// A throwaway `tailscale` stub first on PATH: every call is logged, one
// argument per line, and `failRename` makes `set --nickname=` exit non-zero.
const withTailscaleStub = (failRename, run) => {
  const dir = mkdtempSync(path.join(tmpdir(), "tailfin-rename-"));
  const log = path.join(dir, "calls.log");
  const stub = [
    "#!/bin/sh",
    `{ printf '%s\\n' \"$@\"; printf '.\\n'; } >> "${log}"`,
    'case "$1:$2" in set:--nickname=*) exit 3;; esac',
    "exit 0",
  ];
  try {
    if (!failRename) stub.splice(2, 1);
    writeFileSync(path.join(dir, "tailscale"), stub.join("\n") + "\n");
    chmodSync(path.join(dir, "tailscale"), 0o755);
    return run((script) => {
      const r = spawnSync("/bin/bash", ["-c", script], {
        encoding: "utf8", timeout: 5000, env: { PATH: dir + ":" + process.env.PATH },
      });
      // each call is one argument per line; the line break after the last
      // argument would read as one more, empty, argument
      const calls = existsSync(log)
        ? readFileSync(log, "utf8").split(".\n").filter((c) => c.trim() !== "")
          .map((c) => c.split("\n").filter((arg) => arg !== ""))
        : [];
      return { ...r, calls };
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

// --- 1. the pure half of the rename --------------------------------------------

test("Model.renamePlan: nothing runs without an id and a nickname", () => {
  assert.equal(Model.renamePlan("", "sel", "name"), null);
  assert.equal(Model.renamePlan("a", "sel", ""), null);
  assert.equal(Model.renamePlan("a", "sel", "   "), null);
  assert.equal(Model.renamePlan(null, "sel", "name"), null);
  assert.equal(Model.renamePlan(undefined, undefined, undefined), null);
});

test("Model.renamePlan: the selected profile is renamed in place", () => {
  const plan = Model.renamePlan("prof-1", "prof-1", "laptop");
  // the stock's quoting: a plainly safe word stays bare, as in stock Model.js
  assert.deepEqual([...plan.command], ["bash", "-c", "tailscale set --nickname=laptop"]);
  assert.deepEqual([...Model.renamePlan("prof-1", "prof-1", "my laptop").command],
    ["bash", "-c", "tailscale set --nickname='my laptop'"]);
  withTailscaleStub(false, (bash) => {
    const r = bash(plan.command[2]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.calls, [["set", "--nickname=laptop"]]);
  });
});

test("Model.renamePlan: another profile is switched to, renamed, and switched back", () => {
  const plan = Model.renamePlan("prof-2", "prof-1", "laptop");
  assert.deepEqual([...plan.command].slice(0, 2), ["bash", "-c"]);
  withTailscaleStub(false, (bash) => {
    const r = bash(plan.command[2]);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.calls, [
      ["switch", "prof-2"],
      ["set", "--nickname=laptop"],
      ["switch", "prof-1"],
    ]);
  });
});

test("Model.renamePlan: the switch back always runs, and a failed rename is what the command reports", () => {
  const plan = Model.renamePlan("prof-2", "prof-1", "laptop");
  withTailscaleStub(true, (bash) => {
    const r = bash(plan.command[2]);
    assert.equal(r.status, 3, `the stub's rename failure must be the exit code (got ${r.status})`);
    assert.deepEqual(r.calls, [
      ["switch", "prof-2"],
      ["set", "--nickname=laptop"],
      ["switch", "prof-1"],   // restored anyway
    ]);
  });
});

test("Model.renamePlan: no selected profile to return to means no plan", () => {
  assert.equal(Model.renamePlan("prof-2", "", "laptop"), null);
});

test("Model.renamePlan: a hostile nickname reaches tailscale as one argument", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "tailfin-rename-pwn-"));
  const marker = path.join(dir, "pwned");
  try {
    const plan = Model.renamePlan("prof-1", "prof-1", `a'; touch ${marker}; '`);
    // the quote inside the nickname is closed, escaped and reopened
    assert.equal(plan.command[2], "tailscale set --nickname='a'\\''; touch " + marker + "; '\\'''");
    withTailscaleStub(false, (bash) => {
      const r = bash(plan.command[2]);
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(r.calls, [["set", "--nickname=a'; touch " + marker + "; '"]]);
      assert.equal(existsSync(marker), false, "the nickname broke out of its argument");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  // an id with shell syntax is quoted too
  const evil = Model.renamePlan("a; id", "sel", "n");
  assert.ok(evil.command[2].includes("tailscale switch 'a; id'"), evil.command[2]);
});

test("Model.shellQuote: safe tokens stay bare, everything else is single-quoted", () => {
  assert.equal(Model.shellQuote("plain-host.ts.net"), "plain-host.ts.net");
  assert.equal(Model.shellQuote("a+b:c@d,e"), "a+b:c@d,e");
  assert.equal(Model.shellQuote(""), "''");
  assert.equal(Model.shellQuote("two words"), "'two words'");
  assert.equal(Model.shellQuote("it's"), "'it'\\''s'");
  assert.equal(Model.shellQuote(null), "''");
});

test("Model.accountSubLabel: the login when the label is not the login, else nothing", () => {
  // label = nickname, so the login is the caption
  assert.equal(Model.accountSubLabel({ nickname: "Laptop", account: "greg@example.com" }), "greg@example.com");
  // label = tailnet
  assert.equal(Model.accountSubLabel({ tailnet: "horse-frog.ts.net", account: "greg@example.com" }), "greg@example.com");
  // label = the login itself: a caption repeating it adds nothing
  assert.equal(Model.accountSubLabel({ account: "greg@example.com" }), "");
  // no login to show
  assert.equal(Model.accountSubLabel({ tailnet: "horse-frog.ts.net" }), "");
  assert.equal(Model.accountSubLabel(null), "");
});

// --- 2. T1: the exit-node rows -------------------------------------------------

test("T1: an exit-node row is a pick-one radio row — no ToggleSwitch", () => {
  const row = component(panelQml, "ExitNodeRow");
  assert.doesNotMatch(row, /ToggleSwitch/, "the row still draws an on/off switch for a pick-one list");
  // the radio: filled and accent when active, empty and dim otherwise
  assert.match(row, /text: exitRow\.activeNode \? "󰐾" : "󰄰"/);
  assert.match(row, /color: exitRow\.activeNode \? Color\.accent :/);
  // the selected row carries the accent stripe
  assert.match(row, /visible: exitRow\.activeNode\n\s+anchors\.left: parent\.left/);
  assert.match(row, /width: Math\.max\(2, Style\.space\(3\)\)/);
  assert.match(row, /height: parent\.height \* 0\.55/);
  assert.match(row, /color: Color\.accent/);
  // the state table's fills: a card at rest, the hover fill, the selected fill
  assert.match(row, /color: exitRow\.current \? root\.selectedFill\n\s+: \(exitNodeMouse\.containsMouse \? root\.hoverFill : Qt\.alpha\(root\.foreground, 0\.06\)\)/);
});

test("T1: the whole row is the click target, and the active row is inert", () => {
  const row = component(panelQml, "ExitNodeRow");
  // today only the left 55 % was clickable
  assert.doesNotMatch(row, /width: parent\.width \* 0\.55/, "the row still has a partial click target");
  assert.match(row, /MouseArea \{[\s\S]*?anchors\.fill: parent/, "no full-row MouseArea");
  // a radio list has no "off": the way out is the banner's Disconnect, so the
  // chosen row is inert (and says so with the arrow cursor)
  assert.match(row, /cursorShape: exitRow\.current \? Qt\.ArrowCursor : Qt\.PointingHandCursor/);
  assert.match(row, /onClicked: if \(!exitRow\.activeNode && !exitRow\.settingNode\) exitRow\.chosen\(\)/);
});

test("T1: the row's states — name, radio, detail, tooltip", () => {
  const row = component(panelQml, "ExitNodeRow");
  // bold name only on the active row
  assert.match(row, /font\.bold: exitRow\.activeNode/);
  // pending: the type glyph spins and the detail says so
  assert.match(row, /running: exitRow\.settingNode/);
  assert.match(row, /text: exitRow\.settingNode \? "Switching…" : exitRow\.detail/);
  // tooltips: Connect on an unselected row, Connected (no action) on the active one
  assert.match(row, /readonly property string actionTooltip: activeNode \? "Connected" : "Connect"/);
  assert.doesNotMatch(row, /"Disconnect"/, "the row no longer disconnects; the banner does");
});

test("T1: the banner carries an explicit Disconnect button and no switch", () => {
  const banner = component(panelQml, "ActiveExitBanner");
  assert.doesNotMatch(banner, /ToggleSwitch/, "the banner still has the always-ON switch");
  assert.match(banner, /text: "Disconnect"/);
  assert.match(banner, /onClicked: tailscale\.setExitNodeHost\(""\)/);
  // an unmistakable button: a border, a radius, a hover fill
  assert.match(banner, /border\.width: 1/);
  assert.match(banner, /border\.color: root\.dim/);
  assert.match(banner, /radius: Style\.cornerRadius/);
  assert.match(banner, /hoverEnabled: true/);
  // the banner itself is painted root.selectedFill, so the spec's hover fill
  // (root.selectedFill) would be invisible on it: the hover is one step up
  assert.match(banner, /color: disconnectMouse\.containsMouse \? Qt\.alpha\(root\.foreground, 0\.2\) : "transparent"/);
});

test("T1: a StatusLine reports a failed switch on the Exit Nodes tab, urgent from the first moment", () => {
  const line = component(panelQml, "StatusLine");
  // the rule the spec states: an error is urgent while lastError is set
  assert.match(line, /color: tailscale\.lastError !== "" \? root\.urgent : root\.dim/);
  assert.match(line, /font\.pixelSize: Style\.font\.bodySmall/);
  assert.match(line, /wrapMode: Text\.WordWrap/);
  assert.match(line, /width: parent\.width/);
  // on the Exit Nodes tab, directly under the header
  const exitCol = block(panelQml, "exitCol");
  const header = exitCol.indexOf('text: "ROUTE ALL TRAFFIC THROUGH"');
  const status = exitCol.indexOf("StatusLine { }");
  const banner = exitCol.indexOf("ActiveExitBanner { }");
  assert.ok(header >= 0, "no header on the Exit Nodes tab");
  assert.ok(status > header, "the StatusLine must sit under the header");
  assert.ok(banner > status, "the banner must follow the StatusLine");
  // and it replaces the old status Text on the Connection tab
  const connCol = block(panelQml, "connCol");
  assert.ok(connCol.indexOf("StatusLine { }") > connCol.indexOf("PanelHero {"), "the Connection tab keeps its status line under the hero");
});

test("T1: the Mullvad region rows are deferred by the spec — they keep their switch", () => {
  const row = component(panelQml, "MullvadRegionRow");
  assert.match(row, /ToggleSwitch \{/);
  assert.match(row, /width: parent\.width \* 0\.55/);
});

// --- 3. T1: choosing is not toggling, in the service ---------------------------

test("T1: Service.chooseExitNode sets the target; it never clears it", () => {
  const choose = fn(serviceQml, "chooseExitNode");
  assert.match(choose, /function chooseExitNode\(peer\)/);
  assert.match(choose, /var target = exitNodeTarget\(peer\)/);
  assert.doesNotMatch(choose, /\? "" :/, "choosing the active node must not turn it off");
  assert.match(choose, /Probe\.wrap\(Probe\.DEADLINE_MS\.exitNode, \["tailscale", "set", "--exit-node=" \+ target\]\)/);
  // the pending row state is keyed on the peer id, like the old setter
  assert.match(choose, /settingExitNodeId = String\(peer\.id \|\| ""\)/);
});

test("T1: setExitNode keeps its toggle — the Mullvad rows and the IPC verb still use it", () => {
  const set = fn(serviceQml, "setExitNode");
  assert.match(set, /var active = peer\.ExitNode === true/);
  assert.match(set, /var target = active \? "" : exitNodeTarget\(peer\)/);
  // the panel's tailnet rows and the keyboard cursor choose instead
  assert.match(panelQml, /onChosen: tailscale\.chooseExitNode\(modelData\)/);
  assert.match(panelQml, /if \(node\) tailscale\.chooseExitNode\(node\)/);
  assert.match(component(panelQml, "MullvadRegionRow"), /onToggled: tailscale\.setExitNode\(regionRow\.peer\)/);
  assert.match(panelQml, /tailscale\.setExitNode\(node\)/, "the IPC exitnode verb keeps its setter");
});

// --- 4. T2: the CONNECTION block ----------------------------------------------

test("T2: ACCOUNT becomes CONNECTION and shows with one profile", () => {
  assert.doesNotMatch(panelQml, /text: "ACCOUNT"/, "the block is still titled ACCOUNT");
  assert.match(panelQml, /text: "CONNECTION"/);
  assert.match(panelQml, /visible: tailscale\.installed && tailscale\.running && tailscale\.accounts\.length > 0/,
    "the block must show with one profile (it needed > 1)");
  // compact variant: with one profile the row needs no header
  assert.match(panelQml, /visible: tailscale\.accounts\.length > 1\n\s+text: "CONNECTION"/);
});

test("T2: the block sits directly under the status line, before THIS DEVICE", () => {
  const connCol = block(panelQml, "connCol");
  const status = connCol.indexOf("StatusLine { }");
  const connection = connCol.indexOf('text: "CONNECTION"');
  const device = connCol.indexOf('text: "THIS DEVICE"');
  assert.ok(status >= 0, "no StatusLine on the Connection tab");
  assert.ok(connection > status, "CONNECTION must follow the status line");
  assert.ok(device > connection, "CONNECTION must come before THIS DEVICE");
});

test("T2: the row shows the label, the login as its caption, and a pen", () => {
  const row = component(panelQml, "ConnectionRow");
  assert.match(row, /tailscale\.accountLabel\(account\)/);
  assert.match(row, /tailscale\.accountSubLabel\(account\)/);
  assert.match(row, /font\.bold: connectionRow\.selectedAccount/);
  assert.match(row, /text: "󰒓"/);
  // the pen: hidden at rest, revealed by hover, inert while busy
  assert.match(row, /iconText: "󰏫"/);
  assert.match(row, /tooltipText: "Rename connection \(Shift\+R\)"/);
  assert.match(row, /opacity: connectionRow\.hot \? 1\.0 : 0\.0/);
  assert.match(row, /enabled: connectionRow\.hot && !tailscale\.busy/);
  // space is reserved, so revealing the pen does not shove the name
  assert.match(row, /visible: !connectionRow\.renaming && !connectionRow\.switchingAccount/);
});

test("T2: one profile renames from the row; several keep switching profiles", () => {
  const row = component(panelQml, "ConnectionRow");
  assert.match(row, /if \(tailscale\.accounts\.length === 1\) connectionRow\.beginRename\(\)/);
  assert.match(row, /else if \(!connectionRow\.selectedAccount\) tailscale\.switchAccount\(connectionRow\.accountId\)/);
});

test("T2: the editing contract — Enter saves, Esc and blur cancel, the field starts as the label", () => {
  const row = component(panelQml, "ConnectionRow");
  assert.match(row, /visible: connectionRow\.renaming/);
  assert.match(row, /onAccepted: connectionRow\.finishRename\(true\)/);
  assert.match(row, /Keys\.onEscapePressed: function\(event\) \{\n\s+connectionRow\.finishRename\(false\)/);
  assert.match(row, /onActiveFocusChanged: if \(!activeFocus && connectionRow\.renaming && !connectionRow\.renameInFlight\) connectionRow\.finishRename\(false\)/);
  assert.match(row, /renameField\.selectAll\(\)/);
  assert.match(row, /enabled: !connectionRow\.renameInFlight/);
  // the row turns to the selected fill while editing
  assert.match(row, /color: connectionRow\.renaming \? root\.selectedFill/);
  // the caption says what the keys do, then that it is saving
  assert.match(row, /"Enter to save · Esc to cancel"/);
  assert.match(row, /"Saving…"/);
  // empty, unchanged or cancelled: nothing runs
  assert.match(row, /if \(save && value !== "" && value !== connectionRow\.labelText\)/);
  // a started rename keeps the editor (disabled, "Saving…") until the
  // process ends; a refused one keeps the draft
  assert.match(row, /if \(tailscale\.renameAccount\(connectionRow\.accountId, value\)\) return/);
  assert.match(row, /connectionRow\.saveRefused = true/);
  assert.match(row, /onRenameInFlightChanged: if \(!renameInFlight && connectionRow\.renaming\) root\.closeRename\(\)/);
  // a row rebuilt by an accounts refresh mid-edit gets the draft back
  assert.match(row, /onRenamingChanged: if \(renaming\) connectionRow\.enterRename\(\)/);
  // the draft is seeded BEFORE the row hears `renaming` — enterRename reads
  // it in that very signal (the scratch engine showed an empty field otherwise)
  const begin = row.slice(row.indexOf("function beginRename()"), row.indexOf("function enterRename()"));
  assert.ok(begin.indexOf("root.editingDraft = connectionRow.labelText") < begin.indexOf("root.editingAccountId = connectionRow.accountId"),
    "beginRename must seed the draft before it names the editing account");
  assert.match(row, /Component\.onCompleted: \{[\s\S]*?renameField\.text = root\.editingDraft/);
});

test("T2: the panel owns the editing state, clears it when it closes, and unblocks the keys for the field", () => {
  assert.match(panelQml, /property string editingAccountId: ""/);
  assert.match(panelQml, /property string editingDraft: ""/);
  assert.match(panelQml, /readonly property bool renaming: editingAccountId !== ""/);
  // the hover fill the Machines scrollbar already used, and the exit rows use
  assert.match(panelQml, /readonly property color hoverFill: bar \? Style\.hoverFillFor\(bar\.foreground, Color\.accent\) : "transparent"/);
  // PanelKeyCatcher accepts Space/Enter/j/k/h/l/x first: the field must get them
  assert.match(panelQml, /blocked: root\.copyMenuOpen \|\| root\.renaming/);
  // an unfinished rename must not survive the panel
  assert.match(panelQml, /openFastPoll\.running = false\n\s+root\.editingAccountId = ""/);
  // a refresh that drops the connection being renamed closes the editor
  assert.match(panelQml, /function onAccountsChanged\(\)/);
  assert.match(panelQml, /if \(root\.editingAccountId !== "" && !root\.accountIdExists\(root\.editingAccountId\)\)/);
});

test("T2: Shift+R renames on the Connection tab; plain r still refreshes; keys 1-4 and tab(name) are intact", () => {
  assert.match(panelQml, /else if \(t === "R" && root\.tab === "connection" && root\.canRenameConnection\) root\.beginConnectionRename\(\)/);
  assert.match(panelQml, /else if \(t === "r" \|\| t === "R"\) tailscale\.refresh\(\)/);
  // the pen and the keyboard start the same thing
  assert.match(panelQml, /onClicked: connectionRow\.beginRename\(\)/);
  assert.match(panelQml, /function beginConnectionRename\(\)/);
  // untouched: tab keys, tab switching, the IPC verb
  for (const key of ["1", "2", "3", "4"]) {
    // key 3 is Mullvad's when the tailnet has Mullvad, Machines' otherwise
    assert.match(panelQml, new RegExp(`t === "${key}"[^)]*\\) root\\.setTab\\(`), `key ${key} no longer switches tabs`);
  }
  assert.match(panelQml, /function tab\(name: string\): string \{ root\.setTab\(name\); return "ok" \}/);
});

// --- 5. T2: the rename process -------------------------------------------------

test("T2: Service.renameAccount builds the plan and runs it under a Probe deadline", () => {
  const rename = fn(serviceQml, "renameAccount");
  assert.match(rename, /function renameAccount\(id, nickname\)/);
  assert.match(rename, /if \(!installed \|\| renameProcess\.running \|\| switchProcess\.running \|\| exitNodeProcess\.running\) return false/);
  // the row needs to know whether a rename started
  assert.match(rename, /renameProcess\.running = true\n    return true/);
  assert.match(rename, /var plan = Model\.renamePlan\(id, selectedAccountId, nickname\)/);
  assert.match(rename, /if \(!plan\) return/);
  assert.match(rename, /Probe\.wrap\(Probe\.DEADLINE_MS\.rename, plan\.command\)/);
  assert.match(rename, /renamingAccountId = String\(id \|\| ""\)/);
  // a switch racing a rename would move the daemon mid-script
  assert.match(fn(serviceQml, "switchAccount"), /renameProcess\.running/);
  assert.match(fn(serviceQml, "setExitNode"), /renameProcess\.running/);
  assert.match(fn(serviceQml, "setExitNodeHost"), /renameProcess\.running/);
  assert.match(serviceQml, /readonly property bool busy:[^\n]*renameProcess\.running/);
  // the deadline is a write: whole seconds, generous
  assert.ok(Number.isInteger(Probe.DEADLINE_MS.rename) && Probe.DEADLINE_MS.rename % 1000 === 0);
  assert.ok(Probe.DEADLINE_MS.rename >= 5000, "rename: " + Probe.DEADLINE_MS.rename);
});

test("T2: the rename reports like a preference change — success, error, and the operator gate", () => {
  const body = processBlock(serviceQml, "renameProcess");
  assert.match(body, /stdout: BoundedStdio \{[\s\S]*?proc: renameProcess/);
  assert.match(body, /maxChars: Probe\.MAX_CHARS\.default/);
  assert.match(body, /stderr: BoundedStdio \{[\s\S]*?maxChars: Probe\.MAX_CHARS\.stderr/);
  assert.match(body, /root\.noteProbeExit\("rename", exitCode\)/);
  // the flag comes down on every exit path
  assert.match(body, /root\.renamingAccountId = ""/);
  assert.match(body, /delayedRefresh\.restart\(\)/);
  // success: a dim line for 2.2 s and the accounts cache dropped so the row updates
  assert.match(body, /root\.actionStatus = "Renamed to " \+ root\._renameNickname/);
  assert.match(body, /actionStatusTimer\.restart\(\)/);
  assert.match(body, /root\._lastAccountsRefreshMs = 0/);
  // error: elided, urgent, and the operator gate when tailscale says denied
  assert.match(body, /elideStatus\(stderr \|\| stdout \|\| "Could not rename this connection"\)/);
  assert.match(body, /\/access denied\/i\.test\(stderr\) \|\| \/access denied\/i\.test\(stdout\)/);
  assert.match(body, /root\.accountsAccessDenied = true/);
  assert.match(body, /root\.actionStatus = root\.lastError/);
  // the ledger knows the new probe
  assert.match(serviceQml, /property int renameProbeExit: -1/);
  assert.match(serviceQml, /renameExit: root\.renameProbeExit/);
  assert.match(serviceQml, /else if \(which === "rename"\) root\.renameProbeExit = code/);
  assert.match(serviceQml, /rename: "Connection rename"/);
  // and an unavailable service forgets an in-flight rename
  assert.match(fn(serviceQml, "resetUnavailable"), /renamingAccountId = ""/);
});

test("T2: the service quotes the way the stock does, from one place", () => {
  assert.match(serviceQml, /function shellQuote\(s\) \{\n\s+return Model\.shellQuote\(s\)\n/);
});

// --- 6. release pins -----------------------------------------------------------

test("release: the manifest version is a release and the README carries it", () => {
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(readme.includes(`### v${manifest.version}`),
    `README.md has no changelog entry for v${manifest.version}`);
  // the two redesigns are documented where the features are listed
  assert.match(readme, /CONNECTION|Rename/);
  assert.match(readme, /Disconnect/);
});
