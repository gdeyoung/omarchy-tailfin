import Quickshell.Io
import "Probe.js" as Probe

// A process output stream with a hard budget (v0.7.12, marketplace review
// #16201: "bound both streams before collection").
//
// StdioCollector's own buffer (`text`) is read-only and grows with whatever
// the process prints, and it only updates once the stream ends
// (`waitForEnd`). With `waitForEnd: false` it updates as chunks arrive, so
// this component can watch its length while the run is still going. The
// first update past `maxChars` raises `budgetExceeded`; the owner answers by
// stopping the whole wrapped command (Service.abortRun). Nothing past the
// budget plus one chunk is ever held.
//
// Read `output`, not `text`:
//   - during a run, after a run that printed nothing, and after an
//     over-budget run it is "" — `text` would still show the previous run's
//     stream, because the engine only replaces it when data arrives;
//   - after a run that finished under budget it is the whole stream.
// A new run is detected from `proc.running` rising, so launch sites need no
// reset of their own.
StdioCollector {
  id: root

  /// The Process this stream belongs to.
  property var proc: null

  /// Characters the stream may deliver before the run is stopped.
  property int maxChars: Probe.MAX_CHARS.default

  /// The whole stream once it has finished under budget; "" otherwise.
  property string output: ""

  /// True once this run's stream went over its budget.
  property bool overBudget: false

  /// Raised once per run, the first time the stream is longer than `maxChars`.
  signal budgetExceeded()

  property bool _procRunning: proc ? proc.running : false
  property bool _sawData: false

  waitForEnd: false

  on_ProcRunningChanged: if (_procRunning) {
    output = ""
    overBudget = false
    _sawData = false
  }

  onTextChanged: {
    _sawData = true
    if (!overBudget && text.length > maxChars) {
      overBudget = true
      budgetExceeded()
    }
  }

  onStreamFinished: output = overBudget || !_sawData ? "" : text
}
