import QtQuick
import Quickshell
import Quickshell.Io
import qs.Commons
import "Model.js" as Model
import "Probe.js" as Probe

// gdeyoung.tailfin service — stock omarchy.tailscale Service with fork
// additions (marked): preferences (accept-routes/-dns, shields-up,
// allow-lan-access), exit-node suggest, health warnings, online counts.
//
// v0.7.10: every one-shot command runs under a Probe.js deadline.
// v0.7.12: every output stream has a budget too (BoundedStdio,
// Probe.MAX_CHARS) — a deadline bounds runtime alone, so a run that
// printed without end could still exhaust memory before it fired.
// v0.8.0: the budget is enforced before the buffer (BoundedStdio is a
// streaming parser now — marketplace review #18018), and the connection can
// be renamed from the panel (renameProcess — spec T2).
Item {
  id: root

  property var settings: ({})

  property bool installed: false
  property bool running: false
  property bool needsLogin: false

  // Optimistic off state so the UI reacts the instant you click, rather than
  // waiting for the next status refresh. _desired is -1 while we just follow
  // the real state, or 0/1 while a toggle is still catching up.
  property int _desired: -1
  readonly property bool active: _desired === -1 ? running : (_desired === 1)
  property bool refreshing: false
  property string backendState: "Unknown"
  property string statusText: "Checking…"
  property string selfName: ""
  property string selfDnsName: ""
  property string selfIp: ""
  property string selfUserId: ""
  property bool fileSharing: false
  property string authUrl: ""
  property var peers: []
  // fork: HostName of an active Mullvad exit node (excluded from peers).
  property string activeMullvadExit: ""
  property var exitNodes: []
  property var tailnetExitNodes: []
  property var mullvadExitNodes: []
  property var mullvadRegions: []
  property var accounts: []
  property string selectedAccountId: ""
  property string selectedAccountLabel: ""
  property string switchingAccountId: ""
  // v0.8.0 (spec T2): the connection being renamed, and the name asked for.
  property string renamingAccountId: ""
  property string _renameNickname: ""
  property string settingExitNodeId: ""
  property bool accountsAccessDenied: false
  property string actionStatus: ""
  property string lastError: ""

  // ---- fork: health + preferences + suggest -------------------------------
  property var health: []
  property int onlineCount: 0
  property bool prefsOk: false
  property bool routeAll: false          // accept-routes
  property bool corpDns: true            // accept-dns
  property bool shieldsUp: false
  property bool allowLanAccess: false    // exit-node-allow-lan-access
  property string suggestedExitNode: ""
  property bool suggesting: false
  property bool receiveActive: false    // Taildrop receiver service running
  property bool receiveBusy: false

  // fork: acknowledged health warnings (persisted, per-warning) --------------
  property var ackedHealth: []
  readonly property var visibleHealth: health.filter(function(w) {
    return ackedHealth.indexOf(w) < 0
  })
  readonly property int ackedCount: health.length - visibleHealth.length
  // end fork -----------------------------------------------------------------

  // ---- Probe lifecycle (v0.7.10) ------------------------------------------------
  // Every one-shot command runs under a hard deadline (Probe.js). Last exit
  // code per process: 0 = clean, 124/137 = the run hit its deadline. A killed
  // run keeps the previous sample where the parser guards allow it (a failed
  // status run resets to "Disconnected", as on any failed run), `running`
  // clears on process death, so every `.running` guard re-arms by itself, and
  // the flags set before a run (`refreshing`, `suggesting`, `receiveBusy`,
  // `switchingAccountId`, `settingExitNodeId`) come down in the same
  // onExited handlers. A deadline hit also puts a line in lastError, which the
  // panel shows under the hero until the next clean run clears it.
  property int whichProbeExit: -1
  property int statusProbeExit: -1
  property int statusEmptyStreak: 0 // clean-exit-but-empty status runs in a row (Model.statusRunAction)
  property int prefsProbeExit: -1
  property int exitListProbeExit: -1
  property int accountsProbeExit: -1
  property int suggestProbeExit: -1
  property int receiveProbeExit: -1
  property int receiveSetProbeExit: -1
  property int userIdProbeExit: -1
  property int actionProbeExit: -1
  property int switchProbeExit: -1
  property int loginProbeExit: -1
  property int exitNodeProbeExit: -1
  property int operatorProbeExit: -1
  property int prefSetProbeExit: -1
  property int renameProbeExit: -1
  property int probeFailures: 0      // non-zero exits since load
  property int probeDeadlines: 0     // of those, runs killed at their deadline
  property int probeOverBudgets: 0  // of those, runs stopped for printing past their output budget
  // Which run is being stopped for going over its budget, keyed like
  // Probe.DEADLINE_MS. Set by abortRun, settled by noteProbeExit.
  property var _overBudget: ({})
  // What each probe is called in the deadline notice, keyed like Probe.DEADLINE_MS.
  readonly property var probeNames: ({
    which: "Install check", status: "Status", prefs: "Preferences", exitList: "Exit node list",
    accounts: "Connections", suggest: "Exit node suggestion", receive: "Taildrop receive state",
    receiveSet: "Taildrop receive toggle", userId: "Account name", action: "Tailscale command",
    switch: "Account switch", login: "Tailscale login", exitNode: "Exit node change",
    operator: "Tailscale authorization", prefSet: "Preference change", rename: "Connection rename"
  })

  function noteProbeExit(which: string, code: int) {
    if (which === "which") root.whichProbeExit = code
    else if (which === "status") root.statusProbeExit = code
    else if (which === "prefs") root.prefsProbeExit = code
    else if (which === "exitList") root.exitListProbeExit = code
    else if (which === "accounts") root.accountsProbeExit = code
    else if (which === "suggest") root.suggestProbeExit = code
    else if (which === "receive") root.receiveProbeExit = code
    else if (which === "receiveSet") root.receiveSetProbeExit = code
    else if (which === "userId") root.userIdProbeExit = code
    else if (which === "action") root.actionProbeExit = code
    else if (which === "switch") root.switchProbeExit = code
    else if (which === "login") root.loginProbeExit = code
    else if (which === "exitNode") root.exitNodeProbeExit = code
    else if (which === "operator") root.operatorProbeExit = code
    else if (which === "rename") root.renameProbeExit = code
    else root.prefSetProbeExit = code
    // v0.7.12: a run stopped for printing past its output budget is a
    // failure whatever its exit code, and says so instead of a deadline line.
    var overBudget = root._overBudget[which] === true
    if (overBudget) delete root._overBudget[which]
    if (code !== 0 || overBudget) root.probeFailures++
    if (code === 124 || code === 137) {
      root.probeDeadlines++
      root.lastError = (root.probeNames[which] || which) + " hit its " + Probe.DEADLINE_MS[which] / 1000 + " s limit"
    }
    if (overBudget) {
      root.probeOverBudgets++
      root.lastError = (root.probeNames[which] || which) + " printed more than its output budget and was stopped"
    }
  }

  // v0.7.12, marketplace review #16201: a stream that went over its budget
  // (BoundedStdio) ends its run here instead of at its deadline. SIGTERM goes
  // to the timeout wrapper, which forwards it to the command's whole process
  // group and SIGKILLs the group a second later — the same reap the deadline
  // performs, one signal earlier. The wrapper exits by itself, so `running`
  // clears and every guard re-arms. The run's output is discarded: it is
  // never parsed, it counts as a failure and lastError says why.
  function abortRun(proc, which) {
    if (_overBudget[which]) return
    _overBudget[which] = true
    console.warn("tailscale", (probeNames[which] || which) + " printed past its output budget; stopping the run")
    // Already finished (a short burst just past the budget): nothing to stop.
    if (!proc.running) return
    Quickshell.execDetached(["/usr/bin/kill", "-TERM", String(proc.processId)])
  }

  // Panel.qml's status() IPC verb reports this under `probe`.
  function probeStatus() {
    return {
      whichExit: root.whichProbeExit,
      statusExit: root.statusProbeExit,
      prefsExit: root.prefsProbeExit,
      exitListExit: root.exitListProbeExit,
      accountsExit: root.accountsProbeExit,
      suggestExit: root.suggestProbeExit,
      receiveExit: root.receiveProbeExit,
      receiveSetExit: root.receiveSetProbeExit,
      userIdExit: root.userIdProbeExit,
      actionExit: root.actionProbeExit,
      switchExit: root.switchProbeExit,
      loginExit: root.loginProbeExit,
      exitNodeExit: root.exitNodeProbeExit,
      operatorExit: root.operatorProbeExit,
      prefSetExit: root.prefSetProbeExit,
      renameExit: root.renameProbeExit,
      failures: root.probeFailures,
      deadlines: root.probeDeadlines,
      deadlineMs: Probe.DEADLINE_MS,
      overBudgets: root.probeOverBudgets,
      // v0.8.0: what the budgets cost — characters dropped past them, summed
      // over every stream (BoundedStdio keeps the ledger through Probe.js).
      overBudgetDroppedChars: Probe.droppedChars(),
      maxChars: Probe.MAX_CHARS
    }
  }

  readonly property int refreshIntervalSec: intSetting("refreshIntervalSec", 30, 5, 3600)
  Process {
    id: receiveStateProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: receiveStateOut
      proc: receiveStateProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(receiveStateProcess, "receive")
    }
    onExited: function(exitCode) {
      root.receiveActive = receiveStateOut.output.trim() === "active"
      root.noteProbeExit("receive", exitCode)
    }
  }

  Process {
    id: toggleReceiveProcess
    running: false
    command: []
    onExited: function(exitCode) {
      root.receiveBusy = false
      root.refreshReceiveState()
      root.noteProbeExit("receiveSet", exitCode)
    }
  }

  readonly property bool busy: whichProcess.running || statusProcess.running || mullvadExitNodesProcess.running || accountsProcess.running || actionProcess.running || loginProcess.running || switchProcess.running || renameProcess.running || operatorProcess.running || exitNodeProcess.running || prefsProcess.running || suggestProcess.running || prefSetProcess.running
  readonly property string userName: Quickshell.env("USER") || Quickshell.env("LOGNAME")
  // fork: the real account name, resolved from the actual UID via an absolute
  // /usr/bin/id invocation in the user session (never from env vars, which can
  // be spoofed) and strictly validated before it crosses the pkexec boundary
  // as a direct argv element.
  property string operatorUser: ""
  onOperatorUserRawChanged: {
    var u = String(operatorUserRaw || "")
    if (/^[a-z_][a-z0-9_-]{0,31}$/.test(u)) operatorUser = u
  }
  property string operatorUserRaw: ""

  property string _loginOutput: ""
  property string _loginError: ""
  property bool _loginInProgress: false
  property bool _loginUrlOpened: false
  property string _preLoginAuthUrl: ""
  property double _lastAccountsRefreshMs: 0

  function setting(name, fallback) {
    var value = settings ? settings[name] : undefined
    return value === undefined || value === null ? fallback : value
  }

  function intSetting(name, fallback, min, max) {
    var n = parseInt(String(setting(name, fallback)), 10)
    if (!isFinite(n)) n = fallback
    if (n < min) n = min
    if (n > max) n = max
    return n
  }

  function filterIPv4(ips) {
    return Model.filterIPv4(ips)
  }

  function cleanDnsName(name) {
    return Model.cleanDnsName(name)
  }

  function shortDnsName(name) {
    return Model.shortDnsName(name)
  }

  function displayHostName(hostName, dnsName) {
    return Model.displayHostName(hostName, dnsName)
  }

  function osIcon(os) {
    return Model.osIcon(os)
  }

  function accountLabel(account) {
    return Model.accountLabel(account)
  }

  function accountSubLabel(account) {
    return Model.accountSubLabel(account)
  }

  function copyToClipboard(value, label) {
    var text = String(value || "")
    if (text === "") return
    Quickshell.execDetached(["bash", "-c", "printf %s " + Util.shellQuote(text) + " | wl-copy"])
  }

  function copyPeerIp(peer) {
    if (!peer) return
    var ips = filterIPv4(peer.TailscaleIPs || [])
    copyToClipboard(ips.length > 0 ? ips[0] : "", displayHostName(peer.HostName, peer.DNSName) + " IP")
  }

  function copyPeerName(peer) {
    if (!peer) return
    copyToClipboard(displayHostName(peer.HostName, peer.DNSName), displayHostName(peer.HostName, peer.DNSName) + " name")
  }

  function copyPeerDnsName(peer) {
    if (!peer) return
    copyToClipboard(cleanDnsName(peer.DNSName), displayHostName(peer.HostName, peer.DNSName) + " DNS name")
  }

  function peerAddress(peer) {
    if (!peer) return ""
    if (peer.DNSName) return cleanDnsName(peer.DNSName)
    if (peer.HostName) return String(peer.HostName)
    var ips = filterIPv4(peer.TailscaleIPs || [])
    return ips.length > 0 ? ips[0] : ""
  }

  function canSendFiles(peer) {
    if (!fileSharing || !running || !peer) return false
    return Model.isTaildropTarget(peer, selfUserId)
  }

  // Strict hostname validation: Tailscale HostName/DNSName are DNS labels
  // (letters, digits, hyphens, dots). Anything else — quotes, shell syntax —
  // is rejected before it can reach a shell.
  function validTailnetHost(s) {
    if (!s || s.length > 253) return false
    return /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*\.?$/.test(s)
  }

  // POSIX single-quoting, applied independently to each interpolated value —
  // one implementation for the SSH command and the rename plan (v0.8.0).
  function shellQuote(s) {
    return Model.shellQuote(s)
  }

  function sshPeer(peer) {
    if (!peer || !peer.Online || peer.Mullvad === true) return
    var host = String(peer.HostName || "")
    var dns = String(peer.DNSName || host)
    if (!validTailnetHost(host) || !validTailnetHost(dns)) return
    // fork: `exec a || b` never runs b (exec replaces the shell), so the old
    // one-liner always died inside `tailscale ssh` — which fails instantly for
    // peers that don't advertise Tailscale SSH (SSH_HostKeys). Try tailscale
    // ssh only when advertised; plain ssh over MagicDNS otherwise with
    // accept-new (tailnet hostnames are identity-verified by the control
    // plane). Keep foot open after exit so errors are readable instead of a
    // flash-closed window.
    var cmd = (peer.SSH_HostKeys ? "tailscale ssh " + shellQuote(host) + " 2>/dev/null || " : "")
      + "ssh -o StrictHostKeyChecking=accept-new " + shellQuote(dns)
      + "; st=$?; printf '\\n[ssh exited: %s — press Enter to close]\\n' \"$st\"; read -r _"
    Quickshell.execDetached(["foot", "-T", "ssh " + host, "-e", "sh", "-lc", cmd])
  }

  // Taildrop receive toggle (stock omarchy-tailscale-receive.service)
  function refreshReceiveState() {
    if (!receiveStateProcess.running) {
      receiveStateProcess.command = Probe.wrap(Probe.DEADLINE_MS.receive, ["systemctl", "--user", "is-active", "omarchy-tailscale-receive.service"])
      receiveStateProcess.running = true
    }
  }

  function toggleReceive(on) {
    toggleReceiveProcess.command = Probe.wrap(Probe.DEADLINE_MS.receiveSet, ["systemctl", "--user", on ? "enable" : "disable", "--now", "omarchy-tailscale-receive.service"])
    toggleReceiveProcess.running = true
  }

  function sendFile(peer) {
    if (!canSendFiles(peer)) return
    var target = peerAddress(peer)
    if (target === "") return
    Quickshell.execDetached(["omarchy-tailscale-send", target])
  }

  function refresh(forceAccounts) {
    if (installed) {
      refreshStatusAndAccounts(forceAccounts === true)
      return
    }
    if (!whichProcess.running) {
      refreshing = true
      whichProcess.command = Probe.wrap(Probe.DEADLINE_MS.which, ["which", "tailscale"])
      whichProcess.running = true
    }
  }

  function refreshStatusAndAccounts(forceAccounts) {
    if (!installed) return
    refreshReceiveState()
    var launched = false
    if (!statusProcess.running) {
      refreshing = true
      statusProcess.command = Probe.wrap(Probe.DEADLINE_MS.status, ["tailscale", "status", "--json"])
      root.statusLaunchGen += 1
      statusProcess.running = true
      launched = true
    }
    // fork: preferences ride along on every refresh (unprivileged, ~10ms)
    if (!prefsProcess.running) {
      prefsProcess.command = Probe.wrap(Probe.DEADLINE_MS.prefs, ["tailscale", "debug", "prefs"])
      prefsProcess.running = true
      launched = true
    }
    // end fork
    if (!mullvadExitNodesProcess.running) {
      mullvadExitNodesProcess.command = Probe.wrap(Probe.DEADLINE_MS.exitList, ["tailscale", "exit-node", "list"])
      root.exitListLaunchGen += 1
      mullvadExitNodesProcess.running = true
      launched = true
    }
    var now = Date.now()
    var shouldRefreshAccounts = forceAccounts === true || accounts.length === 0 || now - _lastAccountsRefreshMs > 60000
    if (shouldRefreshAccounts && !accountsProcess.running) {
      _lastAccountsRefreshMs = now
      accountsProcess.command = Probe.wrap(Probe.DEADLINE_MS.accounts, ["tailscale", "switch", "--list", "--json"])
      root.accountsLaunchGen += 1
      accountsProcess.running = true
      launched = true
    }
    // Arm on the launch that needs watching and leave it alone after that.
    // Restarting it every refresh pushes the deadline out ahead of a hung
    // process forever once the refresh interval is shorter than the timeout,
    // and refreshIntervalSec goes down to five seconds.
    if (launched && !pollWatchdog.running) root.armPollWatchdog()
  }

  // v0.7.12: remember which launches this arming is for. pollWatchdog fires
  // 15 s after it is armed, whatever is going by then, and at a 5 s refresh
  // interval that is usually a later, healthy poll: it used to stop that one
  // instead (exit 15, "Disconnected" until the next tick).
  function armPollWatchdog() {
    statusWatchGen = statusLaunchGen
    exitListWatchGen = exitListLaunchGen
    accountsWatchGen = accountsLaunchGen
    pollWatchdog.start()
  }

  function elideStatus(text) {
    var value = String(text || "").replace(/\s+/g, " ").trim()
    return value.length > 140 ? value.substring(0, 137) + "…" : value
  }

  function resetUnavailable(message) {
    running = false
    needsLogin = false
    _desired = -1
    backendState = "Unavailable"
    statusText = message
    selfName = ""
    selfDnsName = ""
    selfIp = ""
    selfUserId = ""
    fileSharing = false
    authUrl = ""
    peers = []
    activeMullvadExit = ""
    exitNodes = []
    tailnetExitNodes = []
    mullvadExitNodes = []
    mullvadRegions = []
    accounts = []
    selectedAccountId = ""
    selectedAccountLabel = ""
    switchingAccountId = ""
    renamingAccountId = ""
    settingExitNodeId = ""
    accountsAccessDenied = false
    // fork
    health = []
    onlineCount = 0
    prefsOk = false
    suggestedExitNode = ""
  }

  function parseStatus(raw) {
    var parsed = Model.parseStatusPlus(raw)   // fork: superset of stock parseStatus
    if (!parsed.ok) {
      resetUnavailable(parsed.message || "Status error")
      lastError = parsed.error || "Failed to parse tailscale status"
      console.warn("tailscale", lastError)
      return
    }
    if (parsed.unavailable) {
      resetUnavailable(parsed.message || "Disconnected")
      return
    }

    backendState = parsed.backendState
    running = parsed.running
    // Reality caught up to the pending toggle — stop overriding.
    if (_desired !== -1 && running === (_desired === 1)) _desired = -1
    needsLogin = parsed.needsLogin
    authUrl = parsed.authUrl
    if (needsLogin && _loginInProgress && !_loginUrlOpened && authUrl !== "" && authUrl !== _preLoginAuthUrl) openAuthUrlFrom(authUrl, false)
    selfName = parsed.selfName
    selfDnsName = parsed.selfDnsName
    selfIp = parsed.selfIp
    selfUserId = parsed.selfUserId
    fileSharing = parsed.fileSharing
    peers = parsed.running ? parsed.peers : []
    activeMullvadExit = parsed.running ? String(parsed.activeMullvadExit || "") : ""
    tailnetExitNodes = parsed.running ? parsed.exitNodes : []
    exitNodes = parsed.running ? tailnetExitNodes.concat(mullvadRegions) : []

    if (needsLogin) statusText = "Needs login"
    else if (running) {
      statusText = "Connected"
      _loginInProgress = false
      _loginUrlOpened = false
      _preLoginAuthUrl = ""
      loginTimeoutTimer.stop()
    } else if (backendState === "Stopped") {
      statusText = "Disconnected"
    } else {
      statusText = backendState
    }
    // fork: health + counts
    health = parsed.health
    onlineCount = parsed.onlineCount
    lastError = ""
  }

  function parseAccounts(raw) {
    var parsed = Model.parseAccounts(raw)
    accounts = parsed.accounts
    selectedAccountId = parsed.selectedAccountId
    selectedAccountLabel = parsed.selectedAccountLabel
    accountsAccessDenied = false
  }

  function parseMullvadExitNodes(raw) {
    mullvadExitNodes = Model.parseExitNodeList(raw)
    mullvadRegions = Model.mullvadRegionOptions(mullvadExitNodes)
    exitNodes = running ? tailnetExitNodes.concat(mullvadRegions) : []
  }

  function toggleTailscale() {
    if (!installed) return
    if (active) down()
    else loginOrUp()
  }

  function down() {
    // No progress status here — the greyed icon and hero line already convey
    // the optimistic off; only surface a message if the command fails.
    _desired = 0
    runAction(["tailscale", "down"])
  }

  function loginOrUp() {
    if (!installed || loginProcess.running) return
    _desired = -1
    var plan = Model.loginPlan(needsLogin, authUrl)
    if (plan.authUrl !== "") {
      _loginUrlOpened = false
      openAuthUrlFrom(plan.authUrl, true)
      return
    }
    _loginOutput = ""
    _loginError = ""
    if (needsLogin) actionStatus = "Starting Tailscale login…"
    else _desired = 1
    _loginInProgress = needsLogin
    _loginUrlOpened = false
    _preLoginAuthUrl = authUrl
    // `tailscale up` has no timeout of its own (blocks forever waiting for
    // Running); the browser login is the plugin's and belongs to tailscaled,
    // so the CLI dying at its limit cancels nothing.
    loginProcess.command = Probe.wrap(Probe.DEADLINE_MS.login, plan.command)
    loginProcess.running = true
    if (needsLogin) loginTimeoutTimer.restart()
  }

  function switchAccount(id) {
    var accountId = String(id || "")
    // v0.8.0: not while the connection is being renamed — the plan switches
    // profiles itself, and two switches at once end on the wrong one.
    if (!installed || accountId === "" || accountId === selectedAccountId || switchProcess.running || renameProcess.running) return
    switchingAccountId = accountId
    switchProcess.command = Probe.wrap(Probe.DEADLINE_MS.switch, ["tailscale", "switch", accountId])
    switchProcess.running = true
  }

  // v0.8.0 (spec T2, stock 4.6): rename this connection — the profile's
  // nickname, never a peer's name (that belongs to the other machine).
  // Like a preference change it needs the operator: without it tailscale
  // answers "Access denied", which the panel turns into its authorize step.
  function renameAccount(id, nickname) {
    // true when a rename started, false when a guard stopped it — the row
    // keeps its editor open in that case instead of dropping the draft.
    if (!installed || renameProcess.running || switchProcess.running || exitNodeProcess.running) return false
    var plan = Model.renamePlan(id, selectedAccountId, nickname)
    if (!plan) return false
    _renameNickname = String(nickname || "").trim()
    renamingAccountId = String(id || "")
    renameProcess.command = Probe.wrap(Probe.DEADLINE_MS.rename, plan.command)
    renameProcess.running = true
    return true
  }

  function exitNodeTarget(peer) {
    if (!peer) return ""
    if (peer.Mullvad === true) {
      var mullvadIps = filterIPv4(peer.TailscaleIPs || [])
      if (mullvadIps.length > 0) return mullvadIps[0]
    }
    return peerAddress(peer)
  }

  function setExitNode(peer) {
    if (!installed || !running || !peer || exitNodeProcess.running || renameProcess.running) return
    var active = peer.ExitNode === true
    var target = active ? "" : exitNodeTarget(peer)
    if (!active && target === "") return
    settingExitNodeId = String(peer.id || "")
    exitNodeProcess.command = Probe.wrap(Probe.DEADLINE_MS.exitNode, ["tailscale", "set", "--exit-node=" + target])
    exitNodeProcess.running = true
  }

  // v0.8.0 (spec T1): picking from the tailnet's exit-node list. Unlike
  // setExitNode this never clears — the active row is not a pick, and the way
  // out is the banner's Disconnect. (The Mullvad region rows and the IPC verb
  // keep the toggling setter.)
  function chooseExitNode(peer) {
    if (!installed || !running || !peer || exitNodeProcess.running || renameProcess.running) return
    var target = exitNodeTarget(peer)
    if (target === "") return
    settingExitNodeId = String(peer.id || "")
    exitNodeProcess.command = Probe.wrap(Probe.DEADLINE_MS.exitNode, ["tailscale", "set", "--exit-node=" + target])
    exitNodeProcess.running = true
  }

  // fork: set by hostname/FQDN (suggest row, "none" row) — target is used
  // verbatim; empty string clears the exit node.
  function setExitNodeHost(target) {
    if (!installed || !running || exitNodeProcess.running || renameProcess.running) return
    settingExitNodeId = target === "" ? "none" : "host:" + target
    exitNodeProcess.command = Probe.wrap(Probe.DEADLINE_MS.exitNode, ["tailscale", "set", "--exit-node=" + target])
    exitNodeProcess.running = true
  }

  // fork: display name of the active exit node ("" = direct). ExitNodeID
  // in prefs matches the peer NodeID in status, so join on that first, then
  // fall back to the active-exit flag from status.
  function currentExitNodeName() {
    if (!running) return ""
    var activePeer = null
    for (var i = 0; i < peers.length; i++) {
      if (peers[i].ExitNode === true) { activePeer = peers[i]; break }
    }
    if (activePeer) return String(activePeer.HostName || "")
    // Mullvad exit nodes are not in peers — use the recorded active name.
    return activeMullvadExit
  }

  // fork: LAN-access toggle only makes sense while an exit node is in use.
  readonly property bool allowLanRelevant: currentExitNodeName() !== ""

  function authorizeTailscaleOperator() {
    if (!installed || operatorProcess.running) return
    if (operatorUser === "") {
      // Resolve the real UID's name in the user session before doing anything
      // privileged; the authorize button re-fires on the next panel open.
      if (!userIdProcess.running) {
        userIdProcess.command = Probe.wrap(Probe.DEADLINE_MS.userId, ["/usr/bin/id", "-un"])
        userIdProcess.running = true
      }
      return
    }
    actionStatus = "Authorizing Tailscale operator..."
    // Privilege boundary: fixed root-owned executable paths, no shell, and the
    // operator account was resolved + validated in the user session and is
    // passed as a direct argv element. The deadline leaves time to answer the
    // password prompt.
    operatorProcess.command = Probe.wrap(Probe.DEADLINE_MS.operator, ["/usr/bin/pkexec", "/usr/bin/tailscale", "set", "--operator=" + operatorUser])
    operatorProcess.running = true
  }

  function runAction(command, label) {
    if (actionProcess.running) return
    actionStatus = label || ""
    actionProcess.command = Probe.wrap(Probe.DEADLINE_MS.action, command)
    actionProcess.running = true
  }

  function openAuthUrlFrom(text, allowFallback) {
    if (_loginUrlOpened) return true
    var match = String(text || "").match(/https?:\/\/\S+/)
    var url = match && match[0] ? match[0] : (allowFallback === true ? authUrl : "")
    if (url !== "") {
      // Turning on ended up needing browser auth — stop pretending we're up.
      _desired = -1
      _loginUrlOpened = true
      _loginInProgress = false
      loginTimeoutTimer.stop()
      Quickshell.execDetached(["omarchy-launch-browser", url])
      return true
    }
    return false
  }

  // v0.7.12: both buffers are capped (Model.appendBounded). A login that
  // prints past its budget is stopped like any other over-budget run; the
  // auth link is the first line, long before the cap.
  function handleLoginOutput(data, isError) {
    var text = String(data || "")
    var kept = Model.appendBounded(isError ? _loginError : _loginOutput, text + "\n", Probe.MAX_CHARS.login)
    if (isError) _loginError = kept.text
    else _loginOutput = kept.text
    if (kept.over) {
      abortRun(loginProcess, "login")
      return
    }
    if (_loginInProgress && !_loginUrlOpened) openAuthUrlFrom(text, false)
  }

  Timer {
    id: refreshTimer
    interval: root.refreshIntervalSec * 1000
    repeat: true
    running: true
    triggeredOnStart: true
    onTriggered: root.refresh()
  }

  Timer {
    // After a fresh boot the startup poll usually lands before tailscaled has
    // connected, which left the icon stale until the next periodic refresh.
    // Poll quickly until the service shows up, or give up after ~30 seconds.
    id: startupRamp
    property int ticks: 0
    interval: 2000
    repeat: true
    running: true
    onTriggered: {
      ticks += 1
      if (root.running || ticks >= 15) startupRamp.running = false
      else root.refresh()
    }
  }

  Timer {
    id: delayedRefresh
    interval: 600
    repeat: false
    onTriggered: root.refresh()
  }

  // How many times each polled command has been launched, and the launch
  // pollWatchdog was armed over (see armPollWatchdog).
  property int statusLaunchGen: 0
  property int exitListLaunchGen: 0
  property int accountsLaunchGen: 0
  property int statusWatchGen: -1
  property int exitListWatchGen: -1
  property int accountsWatchGen: -1

  Timer {
    // Every poll is skipped while its own process is still running, so one that
    // never exits — tailscale can hang on a network that is coming and going —
    // silently stops the panel refreshing at all, and it stays stopped. Reap
    // the runs it was armed over well inside the refresh interval, so the next
    // tick starts clean.
    id: pollWatchdog
    interval: 15000
    repeat: false
    onTriggered: {
      // Only the runs this arming was for. One that began after it was armed
      // has had no 15 s and is not the run that looked hung: leave it, and
      // watch it in its own turn.
      var again = false
      var verdict = Probe.watchdogVerdict(root.statusWatchGen, root.statusLaunchGen, statusProcess.running)
      if (verdict === "stop") {
        console.warn("tailscale", "poll watchdog stopped status")
        statusProcess.running = false
      } else if (verdict === "watch") {
        root.statusWatchGen = root.statusLaunchGen
        again = true
      }
      verdict = Probe.watchdogVerdict(root.exitListWatchGen, root.exitListLaunchGen, mullvadExitNodesProcess.running)
      if (verdict === "stop") {
        console.warn("tailscale", "poll watchdog stopped the exit-node list")
        mullvadExitNodesProcess.running = false
      } else if (verdict === "watch") {
        root.exitListWatchGen = root.exitListLaunchGen
        again = true
      }
      verdict = Probe.watchdogVerdict(root.accountsWatchGen, root.accountsLaunchGen, accountsProcess.running)
      if (verdict === "stop") {
        console.warn("tailscale", "poll watchdog stopped the account list")
        accountsProcess.running = false
      } else if (verdict === "watch") {
        root.accountsWatchGen = root.accountsLaunchGen
        again = true
      }
      if (again) pollWatchdog.start()
    }
  }

  Timer {
    id: actionStatusTimer
    interval: 2200
    repeat: false
    onTriggered: root.actionStatus = ""
  }

  Timer {
    id: loginTimeoutTimer
    interval: 10000
    repeat: false
    onTriggered: {
      if (!root._loginInProgress || root._loginUrlOpened) return
      if (!root.openAuthUrlFrom(root.authUrl, true)) {
        root._loginInProgress = false
        root.actionStatus = "Tailscale login link not available yet"
      }
    }
  }

  Process {
    id: whichProcess
    running: false
    command: []
    onExited: function(exitCode) {
      root.installed = exitCode === 0
      if (root.installed) root.refreshStatusAndAccounts()
      else {
        root.refreshing = false
        root.resetUnavailable("Not installed")
      }
      root.noteProbeExit("which", exitCode)
    }
  }

  Process {
    id: statusProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: statusStdout
      proc: statusProcess
      maxChars: Probe.MAX_CHARS.status
      onBudgetExceeded: root.abortRun(statusProcess, "status")
    }
    stderr: BoundedStdio {
      id: statusStderr
      proc: statusProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(statusProcess, "status")
    }
    onExited: function(exitCode) {
      root.refreshing = false
      var stdout = String(statusStdout.output)
      var stderr = String(statusStderr.output)
      // A clean exit with no output means onExited ran before the collector
      // delivered stdout, not that tailscaled is down. Flipping to
      // "Disconnected" here made the bar flicker; keep the last state and
      // re-poll instead. (PR #1.) Bounded by Model.statusRunAction: after
      // MAX_EMPTY_STATUS_STREAK empty runs in a row the output is believed and
      // handled as before, so a CLI that prints nothing can neither hold a
      // stale "connected" state nor keep the 600 ms re-poll going.
      var action = Model.statusRunAction(exitCode, stdout, root.statusEmptyStreak)
      if (action === "keep") {
        root.statusEmptyStreak += 1
        console.warn("tailscale", "empty status output; keeping last state ("
                     + root.statusEmptyStreak + "/" + Model.MAX_EMPTY_STATUS_STREAK + ")")
        root.noteProbeExit("status", exitCode)
        delayedRefresh.restart()
        return
      }
      root.statusEmptyStreak = 0
      if (exitCode === 0) root.parseStatus(stdout)
      else {
        console.warn("tailscale", "status exited " + exitCode + ": " + stderr.trim())
        root.resetUnavailable("Disconnected")
        root.lastError = root.elideStatus(stderr)
      }
      root.noteProbeExit("status", exitCode)
    }
  }

  Process {
    id: accountsProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: accountsStdout
      proc: accountsProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(accountsProcess, "accounts")
    }
    stderr: BoundedStdio {
      id: accountsStderr
      proc: accountsProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(accountsProcess, "accounts")
    }
    onExited: function(exitCode) {
      var stdout = String(accountsStdout.output)
      var stderr = String(accountsStderr.output)
      if (exitCode === 0) root.parseAccounts(stdout)
      else {
        root.parseAccounts("")
        if (/profiles access denied/i.test(stderr) || /profiles access denied/i.test(stdout)) {
          root.accountsAccessDenied = true
          root.lastError = "Authorize Tailscale operator to show connections"
        } else {
          root.lastError = elideStatus(stderr || stdout || "Could not list Tailscale connections")
        }
      }
      root.noteProbeExit("accounts", exitCode)
    }
  }

  Process {
    id: mullvadExitNodesProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: mullvadExitNodesStdout
      proc: mullvadExitNodesProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(mullvadExitNodesProcess, "exitList")
    }
    stderr: BoundedStdio {
      id: mullvadExitNodesStderr
      proc: mullvadExitNodesProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(mullvadExitNodesProcess, "exitList")
    }
    onExited: function(exitCode) {
      var stdout = String(mullvadExitNodesStdout.output)
      if (exitCode === 0) root.parseMullvadExitNodes(stdout)
      else root.parseMullvadExitNodes("")
      root.noteProbeExit("exitList", exitCode)
    }
  }

  Process {
    id: actionProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: actionStdout
      proc: actionProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(actionProcess, "action")
    }
    stderr: BoundedStdio {
      id: actionStderr
      proc: actionProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(actionProcess, "action")
    }
    onExited: function(exitCode) {
      var stdout = String(actionStdout.output)
      var stderr = String(actionStderr.output)
      if (exitCode !== 0) {
        root._desired = -1
        root.lastError = elideStatus(stderr || stdout || "Tailscale command failed")
        root.actionStatus = root.lastError
        actionStatusTimer.restart()
      } else {
        root.lastError = ""
        root.actionStatus = ""
      }
      root.noteProbeExit("action", exitCode)
      delayedRefresh.restart()
    }
  }

  Process {
    id: loginProcess
    running: false
    command: []
    // output-bounded: no split marker, so the engine keeps no partial line;
    // Model.appendBounded caps what handleLoginOutput keeps.
    stdout: SplitParser { splitMarker: ""; onRead: function(data) { root.handleLoginOutput(data, false) } }
    stderr: SplitParser { splitMarker: ""; onRead: function(data) { root.handleLoginOutput(data, true) } }
    onExited: function(exitCode) {
      var combined = String(root._loginOutput || "") + "\n" + String(root._loginError || "")
      var opened = root.openAuthUrlFrom(combined, true)
      if (exitCode !== 0 && !opened) {
        root._desired = -1
        root._loginInProgress = false
        root.lastError = elideStatus(combined || "tailscale up failed")
        root.actionStatus = root.lastError
        actionStatusTimer.restart()
      } else if (!opened) {
        root.lastError = ""
        root.actionStatus = ""
      }
      root.noteProbeExit("login", exitCode)
      delayedRefresh.restart()
    }
  }

  Process {
    id: switchProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: switchStdout
      proc: switchProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(switchProcess, "switch")
    }
    stderr: BoundedStdio {
      id: switchStderr
      proc: switchProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(switchProcess, "switch")
    }
    onExited: function(exitCode) {
      var stdout = String(switchStdout.output)
      var stderr = String(switchStderr.output)
      if (exitCode !== 0) {
        root.lastError = elideStatus(stderr || stdout || "Account switch failed")
        root.actionStatus = root.lastError
        actionStatusTimer.restart()
      } else {
        root.lastError = ""
        root.actionStatus = ""
        root._lastAccountsRefreshMs = 0
      }
      root.switchingAccountId = ""
      root.noteProbeExit("switch", exitCode)
      delayedRefresh.restart()
    }
  }

  // v0.8.0 (spec T2): reports like a preference change — a dim line for
  // 2.2 s on success, an urgent one that stays on failure, and the accounts
  // cache dropped so the row shows the new name without waiting for its tick.
  Process {
    id: renameProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: renameStdout
      proc: renameProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(renameProcess, "rename")
    }
    stderr: BoundedStdio {
      id: renameStderr
      proc: renameProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(renameProcess, "rename")
    }
    onExited: function(exitCode) {
      var stdout = String(renameStdout.output)
      var stderr = String(renameStderr.output)
      if (exitCode !== 0) {
        if (/access denied/i.test(stderr) || /access denied/i.test(stdout)) {
          root.accountsAccessDenied = true
          root.lastError = "Authorize Tailscale operator to rename this connection"
        } else {
          root.lastError = elideStatus(stderr || stdout || "Could not rename this connection")
        }
        root.actionStatus = root.lastError
        actionStatusTimer.restart()
      } else {
        root.lastError = ""
        root.actionStatus = "Renamed to " + root._renameNickname
        actionStatusTimer.restart()
        root._lastAccountsRefreshMs = 0
      }
      root.renamingAccountId = ""
      root.noteProbeExit("rename", exitCode)
      delayedRefresh.restart()
    }
  }

  Process {
    id: exitNodeProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: exitNodeStdout
      proc: exitNodeProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(exitNodeProcess, "exitNode")
    }
    stderr: BoundedStdio {
      id: exitNodeStderr
      proc: exitNodeProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(exitNodeProcess, "exitNode")
    }
    onExited: function(exitCode) {
      var stdout = String(exitNodeStdout.output)
      var stderr = String(exitNodeStderr.output)
      if (exitCode !== 0) {
        root.lastError = elideStatus(stderr || stdout || "Exit node selection failed")
        root.actionStatus = root.lastError
        actionStatusTimer.restart()
      } else {
        root.lastError = ""
        root.actionStatus = ""
      }
      root.settingExitNodeId = ""
      root.noteProbeExit("exitNode", exitCode)
      delayedRefresh.restart()
    }
  }

  Process {
    id: userIdProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: userIdStdout
      proc: userIdProcess
      maxChars: Probe.MAX_CHARS.userId
      onBudgetExceeded: root.abortRun(userIdProcess, "userId")
    }
    onExited: function(exitCode) {
      root.operatorUserRaw = userIdStdout.output.trim()
      if (exitCode !== 0) {
        root.lastError = "Could not resolve the current account name"
        root.actionStatus = root.lastError
      }
      root.noteProbeExit("userId", exitCode)
    }
  }

  Process {
    id: operatorProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: operatorStdout
      proc: operatorProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(operatorProcess, "operator")
    }
    stderr: BoundedStdio {
      id: operatorStderr
      proc: operatorProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(operatorProcess, "operator")
    }
    onExited: function(exitCode) {
      var stdout = String(operatorStdout.output)
      var stderr = String(operatorStderr.output)
      if (exitCode !== 0) {
        root.lastError = elideStatus(stderr || stdout || "Tailscale authorization failed")
        root.actionStatus = root.lastError
        actionStatusTimer.restart()
      } else {
        root.accountsAccessDenied = false
        root.lastError = ""
        root.actionStatus = "Tailscale operator authorized"
        actionStatusTimer.restart()
        root._lastAccountsRefreshMs = 0
      }
      root.noteProbeExit("operator", exitCode)
      delayedRefresh.restart()
    }
  }

  // ---- fork: preferences + suggest ----------------------------------------
  // Writes go through prefSetProcess; each emits its own actionStatus line
  // and ends with delayedRefresh so prefs + status re-read truth.
  // Pref writes REQUIRE the operator (root) — without it tailscale prints
  // "Access denied" and the process exits non-zero, which surfaces as
  // lastError. The panel gates the switches on accountsAccessDenied so the
  // user is offered the pkexec authorize step before the first failure.
  function setPref(flag, value) {
    if (!installed || !running || prefSetProcess.running) return
    prefSetProcess.command = Probe.wrap(Probe.DEADLINE_MS.prefSet, ["tailscale", "set", flag + "=" + (value ? "true" : "false")])
    prefSetProcess.running = true
  }

  function setRouteAll(on) {
    routeAll = on   // optimistic; reverted on failure via prefs re-read
    setPref("--accept-routes", on)
  }

  function setCorpDns(on) {
    corpDns = on
    setPref("--accept-dns", on)
  }

  function setShieldsUp(on) {
    shieldsUp = on
    setPref("--shields-up", on)
  }

  function setAllowLanAccess(on) {
    allowLanAccess = on
    setPref("--exit-node-allow-lan-access", on)
  }

  function refreshSuggest() {
    if (!installed || !running || suggestProcess.running) return
    suggesting = true
    suggestProcess.command = Probe.wrap(Probe.DEADLINE_MS.suggest, ["tailscale", "exit-node", "suggest"])
    suggestProcess.running = true
  }

  Process {
    id: prefsProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: prefsStdout
      proc: prefsProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(prefsProcess, "prefs")
    }
    stderr: BoundedStdio {
      id: prefsStderr
      proc: prefsProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(prefsProcess, "prefs")
    }
    onExited: function(exitCode) {
      if (exitCode === 0) {
        var parsed = Model.parsePrefs(prefsStdout.output)
        if (parsed.ok) {
          root.prefsOk = true
          root.routeAll = parsed.routeAll
          root.corpDns = parsed.corpDns
          root.shieldsUp = parsed.shieldsUp
          root.allowLanAccess = parsed.allowLanAccess
        }
      }
      // Non-zero or unparseable: leave last-known prefs; prefsOk stays as-is
      // after first success (a transient failure shouldn't blank the panel).
      root.noteProbeExit("prefs", exitCode)
    }
  }

  Process {
    id: suggestProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: suggestStdout
      proc: suggestProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(suggestProcess, "suggest")
    }
    stderr: BoundedStdio {
      id: suggestStderr
      proc: suggestProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(suggestProcess, "suggest")
    }
    onExited: function(exitCode) {
      root.suggesting = false
      if (exitCode === 0) {
        root.suggestedExitNode = Model.parseSuggest(suggestStdout.output)
      } else {
        root.suggestedExitNode = ""
      }
      root.noteProbeExit("suggest", exitCode)
    }
  }

  Process {
    id: prefSetProcess
    running: false
    command: []
    stdout: BoundedStdio {
      id: prefSetStdout
      proc: prefSetProcess
      maxChars: Probe.MAX_CHARS.default
      onBudgetExceeded: root.abortRun(prefSetProcess, "prefSet")
    }
    stderr: BoundedStdio {
      id: prefSetStderr
      proc: prefSetProcess
      maxChars: Probe.MAX_CHARS.stderr
      onBudgetExceeded: root.abortRun(prefSetProcess, "prefSet")
    }
    onExited: function(exitCode) {
      var stdout = String(prefSetStdout.output)
      var stderr = String(prefSetStderr.output)
      if (exitCode !== 0) {
        // Access denied = operator not authorized: offer the authorize step.
        if (/access denied/i.test(stderr) || /access denied/i.test(stdout)) {
          root.accountsAccessDenied = true
          root.lastError = "Authorize Tailscale operator to change preferences"
        } else {
          root.lastError = elideStatus(stderr || stdout || "Preference change failed")
        }
        root.actionStatus = root.lastError
        actionStatusTimer.restart()
      } else {
        root.lastError = ""
        root.actionStatus = ""
      }
      root.noteProbeExit("prefSet", exitCode)
      delayedRefresh.restart()
    }
  }
  // end fork -----------------------------------------------------------------

  // fork: acknowledged-health persistence ------------------------------------
  // Stock Omarchy pattern (Style.qml): FileView watches the file, loads on
  // change, writes go through Quickshell's file API. Watched both ways so an
  // external rm shows warnings again instantly and acks survive restarts.
  function ackHealth(warning) {
    if (ackedHealth.indexOf(warning) < 0) {
      ackedHealth = ackedHealth.concat([warning])
      _saveAckedHealth()
    }
  }

  function unackAll() {
    if (ackedHealth.length > 0) {
      ackedHealth = []
      _saveAckedHealth()
    }
  }

  function _saveAckedHealth() {
    var s = JSON.stringify(ackedHealth)
    try {
      ackedFile.setText(s)
    } catch (e) {
      // Dir may not exist yet in the first seconds after install; the
      // startup mkdir (ackDirProcess) will land shortly — retry once.
      _ackWritePending = s
      ackRetryTimer.restart()
    }
  }

  property string _ackWritePending: ""
  readonly property string ackStateDir: Quickshell.env("HOME") + "/.local/state/gdeyoung.tailfin"

  // mkdir -p at startup: FileView.setText cannot create parent dirs.
  Component.onCompleted: Quickshell.execDetached(["mkdir", "-p", ackStateDir])

  Timer {
    id: ackRetryTimer
    interval: 800
    repeat: false
    onTriggered: {
      if (root._ackWritePending !== "") {
        try {
          ackedFile.setText(root._ackWritePending)
          root._ackWritePending = ""
        } catch (e) { /* lost ack: warning simply re-appears */ }
      }
    }
  }

  FileView {
    id: ackedFile
    path: root.ackStateDir + "/acked-health.json"
    watchChanges: true
    printErrors: false

    onLoaded: function() {
      try {
        var parsed = JSON.parse(ackedFile.text())
        root.ackedHealth = Array.isArray(parsed) ? parsed : []
      } catch (e) {
        root.ackedHealth = []
      }
    }
    onLoadFailed: function() {
      // Absent/unreadable file = nothing acknowledged.
      root.ackedHealth = []
    }
  }
  // end fork -----------------------------------------------------------------
}
