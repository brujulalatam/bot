// Timer cases of lyzard.js.dynamic-code-evaluation (the other cases are in javascript.js).
function run() {}

function timers(input) {
  // ruleid: lyzard.js.dynamic-code-evaluation
  setTimeout("run(" + input + ")", 10);
  // ruleid: lyzard.js.dynamic-code-evaluation
  setInterval(`run(${input})`, 1000);
  // ok: lyzard.js.dynamic-code-evaluation
  setTimeout(run, 10);
  // ok: lyzard.js.dynamic-code-evaluation
  setTimeout(() => run(input), 10);
  // ok: lyzard.js.dynamic-code-evaluation
  setInterval(function () { run(); }, 1000);
}

timers("x");
