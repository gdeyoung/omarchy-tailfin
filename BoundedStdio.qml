import QtQuick
import Quickshell
import Quickshell.Io
import "Model.js" as Model
import "Probe.js" as Probe

// A process output stream with a hard budget.
//
// v0.7.12, marketplace review #16201: "bound both streams before collection".
// v0.8.0, marketplace review #18018: "Quickshell appends each chunk before
// the budget check and keeps buffering while the asynchronous stop takes
// effect. Please cap stdout and stderr before they enter the collector, or
// use a streaming parser that retains at most the configured budget."
//
// That is what this is. The engine's StdioCollector holds every byte the
// process prints, and stopping the run is asynchronous, so watching its
// length left well over the budget in memory. This component is a SplitParser
// with no split marker instead: the engine hands each chunk over as it
// arrives and keeps nothing (a marker would make it hold a partial segment),
// and the cap is applied here, before anything is retained — at most
// `maxChars`, per stream, whatever the process prints.
//
// The first chunk that crosses the budget raises `budgetExceeded`; the owner
// answers by stopping the whole wrapped command (Service.abortRun). What does
// not fit is dropped and counted in `droppedChars` and in Probe's ledger.
//
// Read `output`:
//   - after a run it is the whole stream, if the run stayed under budget;
//   - after an over-budget run it is "" (such a stream is never parsed).
// A new run starts clean: the reset hangs on the Process's own `started`
// signal, which fires before its first byte and does not depend on when the
// engine happens to notify `running` (it notifies it after `exited`).
SplitParser {
  id: root

  /// The Process this stream belongs to.
  property var proc: null

  /// Characters the stream may deliver before the run is stopped.
  property int maxChars: Probe.MAX_CHARS.default

  /// The whole stream once it has finished under budget; "" otherwise.
  property string output: overBudget ? "" : _kept

  /// True once this run's stream went over its budget.
  property bool overBudget: false

  /// Characters this run's stream delivered past `maxChars`.
  property int droppedChars: 0

  /// Raised once per run, the first time the stream is longer than `maxChars`.
  signal budgetExceeded()

  // Everything the component retains: at most `maxChars`, never the engine's
  // buffer.
  property string _kept: ""

  splitMarker: ""

  // A new run has begun: nothing retained, nothing over budget yet.
  function reset() {
    overBudget = false
    droppedChars = 0
    _kept = ""
  }

  // A SplitParser has no default property, so the listener lives in a
  // property. `started` fires before the run's first byte.
  property Connections _starts: Connections {
    target: root.proc
    function onStarted() { root.reset() }
  }

  onRead: function(data) {
    var kept = Model.capStream(_kept, data, maxChars)
    _kept = kept.text
    droppedChars += kept.dropped
    Probe.noteDropped(kept.dropped)
    if (kept.over && !overBudget) {
      overBudget = true
      budgetExceeded()
    }
  }
}
