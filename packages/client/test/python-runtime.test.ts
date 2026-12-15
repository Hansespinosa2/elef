import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseHTML } from "linkedom";
import {
  PYTHON_ERROR_CLASS,
  clearPythonExecutionCache,
  getPythonWorkerMessageCount,
  getPythonExecutionCacheStatsForTests,
  mountPythonExecutionResult,
  pythonWorkerUrl,
  renderPythonBlocks,
  resetPythonWorkerMessageCount,
  runPythonCode,
  sanitizePythonTable,
  setPythonExecutionTimeoutForTests,
  setPythonExecutorForTests,
} from "../src/features/editor/python_runtime.js";
import {
  PYODIDE_PREAMBLE,
  executePythonWithBuiltInEngine,
  pythonPackagesForCode,
  runPythonWorkerRequest
} from "../src/features/editor/python_worker.js";

function setupDom(html: string): { document: Document; root: HTMLElement } {
  const { document } = parseHTML(`<html><head><base href="https://elef.test/"></head><body><div id="root">${html}</div></body></html>`);
  const view = (document as unknown as { defaultView?: unknown }).defaultView;
  (globalThis as Record<string, unknown>)["window"] = view ?? { document };
  (globalThis as Record<string, unknown>)["document"] = document;
  const root = document.getElementById("root") as unknown as HTMLElement;
  return { document, root };
}

function useOfflineWorkerForTests(): void {
  setPythonExecutorForTests((code, theme, options) =>
    runPythonWorkerRequest(code, theme, options?.runtimeBaseUrl || "/python-runtime/")
  );
}

test("Pyodide preamble is valid Python source", () => {
  const result = spawnSync("python3", ["-c", "import ast, sys; ast.parse(sys.stdin.read())"], {
    input: PYODIDE_PREAMBLE,
    encoding: "utf8"
  });
  assert.equal(result.status, 0, result.stderr);
});

test("Pyodide prepares Matplotlib inside frame execution after package loading", () => {
  const frameRunner = PYODIDE_PREAMBLE.indexOf("def _elef_run_single_frame(");
  const matplotlibImport = PYODIDE_PREAMBLE.indexOf("import matplotlib");

  assert.ok(frameRunner >= 0);
  assert.ok(matplotlibImport > frameRunner);
  assert.ok(!PYODIDE_PREAMBLE.slice(0, frameRunner).includes("import matplotlib"));
});

test("Python package loading is limited to shipped packages", () => {
  assert.deepEqual(
    pythonPackagesForCode("import numpy as np\nfrom sklearn.linear_model import LinearRegression\nimport matplotlib.pyplot as plt\nimport pandas as pd"),
    ["numpy", "scikit-learn", "matplotlib", "pandas"]
  );
  assert.deepEqual(pythonPackagesForCode("import js\nimport urllib\nfrom micropip import install"), []);
});

test("worker bounds fallback output before returning it to the sandbox", () => {
  const result = executePythonWithBuiltInEngine('print("x" * 20001)', {
    darkMode: false,
    background: "#ffffff",
    surface: "#ffffff",
    surfaceAlt: "#f5f5f5",
    ink: "#111111",
    muted: "#666666",
    accent: "#008800",
    line: "#cccccc",
    fontFamily: "sans-serif"
  });

  assert.equal(result.ok, false);
  assert.match(result.error ?? "", /output exceeded the 20000 character display limit/);
  assert.ok((result.error ?? "").length < 20_000);

  const tableResult = executePythonWithBuiltInEngine(
    'import pandas as pd\ndf = pd.DataFrame({"value": ["x" * 10000]})\ndf',
    {
      darkMode: false,
      background: "#ffffff",
      surface: "#ffffff",
      surfaceAlt: "#f5f5f5",
      ink: "#111111",
      muted: "#666666",
      accent: "#008800",
      line: "#cccccc",
      fontFamily: "sans-serif"
    }
  );
  assert.equal(tableResult.ok, true);
  assert.ok((tableResult.frames[0]?.dataframeHtml?.length ?? 0) < 20_000);
});

test("Pyodide preamble bounds stdout and shared figure/table output before serialization", () => {
  assert.match(PYODIDE_PREAMBLE, /class _ElefBoundedStringIO\(io\.StringIO\)/);
  assert.match(PYODIDE_PREAMBLE, /output_budget = _ElefOutputBudget\(20000\)/);
  assert.match(PYODIDE_PREAMBLE, /max_rows=100/);
  assert.match(PYODIDE_PREAMBLE, /max_cols=20/);
  assert.match(PYODIDE_PREAMBLE, /table_buf = _ElefBoundedStringIO\(output_budget\)/);
  assert.match(PYODIDE_PREAMBLE, /buf = _ElefBoundedStringIO\(output_budget\)/);
});

test("Python execution code stays in the dedicated worker bundle", async () => {
  const [runtimeSource, editorEntry, buildSource] = await Promise.all([
    readFile(resolve(process.cwd(), "src/features/editor/python_runtime.ts"), "utf8"),
    readFile(resolve(process.cwd(), "src/features/editor/index.ts"), "utf8"),
    readFile(resolve(process.cwd(), "build.mjs"), "utf8")
  ]);

  assert.doesNotMatch(runtimeSource, /from ["']\.\/python_worker\.js["']/);
  assert.doesNotMatch(editorEntry, /executePythonWithBuiltInEngine|runPythonWorkerRequest/);
  assert.match(buildSource, /features", "editor", "python_worker\.ts"\), join\(here, "dist", "python-worker\.js"\)/);
});

test("each executable python block runs in an isolated variable namespace", async () => {
  clearPythonExecutionCache();
  useOfflineWorkerForTests();
  const { root } = setupDom("");

  const first = await runPythonCode("secret_val = 42\nprint(secret_val)", root);
  assert.equal(first.ok, true);
  assert.equal(first.frames[0]?.stdout, "42\n");

  const second = await runPythonCode("print(secret_val)", root);
  assert.equal(second.ok, false);
  assert.match(second.error ?? "", /NameError: name 'secret_val' is not defined/);
});

test("Python output over the display limit is rejected before caching", async () => {
  clearPythonExecutionCache();
  const { root } = setupDom("");
  let executions = 0;
  setPythonExecutorForTests(async () => {
    executions += 1;
    return {
      ok: true,
      frames: [{ value: null, stdout: "x".repeat(5 * 1024 * 1024), figuresSvg: [], dataframeHtml: null }],
      slider: null,
      error: null,
    };
  });

  const first = await runPythonCode("print('large')", root);
  const second = await runPythonCode("print('large')", root);

  assert.equal(first.ok, false);
  assert.match(first.error ?? "", /display limit/);
  assert.equal(second.error, first.error);
  assert.equal(executions, 1);
  setPythonExecutorForTests(null);
});

test("Python execution results evict least-recently-used entries within the byte budget", async () => {
  clearPythonExecutionCache();
  const { root } = setupDom("");
  let executions = 0;
  setPythonExecutorForTests(async () => {
    executions += 1;
    return {
      ok: true,
      frames: [{ value: null, stdout: "x".repeat(500_000), figuresSvg: [], dataframeHtml: null }],
      slider: null,
      error: null,
    };
  });

  try {
    for (let index = 0; index < 40; index += 1) await runPythonCode(`print(${index})`, root);
    const stats = getPythonExecutionCacheStatsForTests();
    assert.ok(stats.entries < 40);
    assert.ok(stats.totalBytes <= 32 * 1024 * 1024);
    await runPythonCode("print(0)", root);
    assert.equal(executions, 41);
  } finally {
    setPythonExecutorForTests(null);
  }
});

test("large Python source does not become an unbounded execution-cache key", async () => {
  clearPythonExecutionCache();
  const { root } = setupDom("");
  setPythonExecutorForTests(async () => ({
    ok: true,
      frames: [{ value: null, stdout: "ok\n", figuresSvg: [], dataframeHtml: null }],
    slider: null,
    error: null,
  }));

  try {
    for (let index = 0; index < 10; index += 1) {
      await runPythonCode(`# ${index}\n${"x".repeat(900_000)}`, root);
    }
    const stats = getPythonExecutionCacheStatsForTests();
    assert.equal(stats.entries, 10);
    assert.ok(stats.keyBytes < 10 * 1024, `expected small hashed keys, got ${stats.keyBytes} bytes`);
    assert.ok(stats.totalBytes <= 32 * 1024 * 1024);
    assert.ok(stats.resultBytes < 64 * 1024);
  } finally {
    setPythonExecutorForTests(null);
  }
});

test("Python execution still runs when digest-based cache key generation fails", async () => {
  clearPythonExecutionCache();
  const { root } = setupDom("");
  const originalCrypto = globalThis.crypto;
  let executions = 0;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { subtle: { digest: async () => { throw new Error("digest unavailable"); } } },
  });
  setPythonExecutorForTests(async () => {
    executions += 1;
    return { ok: true, frames: [], slider: null, error: null };
  });

  try {
    const result = await runPythonCode("print('still runs')", root);
    assert.equal(result.ok, true);
    assert.equal(executions, 1);
    assert.equal(getPythonExecutionCacheStatsForTests().entries, 0);
  } finally {
    Object.defineProperty(globalThis, "crypto", { configurable: true, value: originalCrypto });
    setPythonExecutorForTests(null);
  }
});

test("matplotlib plots and pandas dataframes are captured with theme colors", async () => {
  clearPythonExecutionCache();
  resetPythonWorkerMessageCount();
  useOfflineWorkerForTests();
  const { document, root } = setupDom(`
    <div class="elef-python-block">
      <pre class="elef-python-source">import numpy as np
import pandas as pd
import matplotlib.pyplot as plt

x = np.linspace(0, 6, 12)
y = np.sin(x)
plt.plot(x, y, label="sin(x)")
plt.title("Harmonic Wave")
plt.xlabel("Phase")
plt.ylabel("Amplitude")

df = pd.DataFrame({"metric": ["rmse", "r2"], "score": [0.12, 0.98]})
df</pre>
      <div class="elef-python-output"></div>
    </div>
  `);

  const rendered = await renderPythonBlocks(root);
  assert.equal(rendered, true);
  assert.equal(getPythonWorkerMessageCount(), 0, "opening a Python block must not execute it")
  const runButton = root.querySelector<HTMLButtonElement>("button.elef-python-viewer-run-button")
  assert.ok(runButton, "expected an explicit Run Python control")
  assert.equal(root.querySelector(".elef-python-frame"), null)
  const click = document.createEvent("Event")
  click.initEvent("click", true, true)
  runButton.dispatchEvent(click)

  for (let attempt = 0; attempt < 100 && !root.querySelector(".elef-python-figures img.elef-python-svg"); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  const figure = root.querySelector<HTMLImageElement>(".elef-python-figures img.elef-python-svg");
  assert.ok(figure, "expected a blob-backed Python figure image");
  assert.match(figure.getAttribute("src") || "", /^blob:/);
  const svg = await fetch(figure.src).then((response) => response.text());
  assert.match(svg, /Harmonic Wave/);
  assert.match(svg, /elef-python-series-line/);

  const table = root.querySelector("table.elef-python-dataframe");
  assert.ok(table, "expected rendered DataFrame HTML table");
  assert.match(table.textContent ?? "", /rmse/);
  assert.match(table.textContent ?? "", /0\.98/);
});

test("scikit-learn LinearRegression fits and predicts in executable blocks", async () => {
  clearPythonExecutionCache();
  useOfflineWorkerForTests();
  const { root } = setupDom("");

  const result = await runPythonCode(
    [
      "from sklearn.linear_model import LinearRegression",
      "model = LinearRegression()",
      "model.fit([1, 2, 3, 4], [3, 5, 7, 9])",
      "preds = model.predict([5, 6])",
      "print(round(preds[0], 1), round(preds[1], 1))",
    ].join("\n"),
    root,
  );
  assert.equal(result.ok, true);
  assert.equal(result.frames[0]?.stdout, "11 13\n");
});

test("elef.slider pre-computes discrete frames and scrubs in pure JS with zero worker round-trips", async () => {
  clearPythonExecutionCache();
  useOfflineWorkerForTests();
  resetPythonWorkerMessageCount();
  const { document, root } = setupDom(`
    <div class="elef-python-block">
      <pre class="elef-python-source">import elef
import numpy as np
import matplotlib.pyplot as plt

freq = elef.slider("Frequency", 1, 5, step=1, value=2)
x = np.linspace(0, 3, 10)
plt.plot(x, np.sin(freq * x))
plt.title(f"Freq {freq} Hz")
print(f"active={freq}")</pre>
      <div class="elef-python-output"></div>
    </div>
  `);

  const block = root.querySelector(".elef-python-block") as HTMLElement;
  const result = await runPythonCode(
    block.querySelector(".elef-python-source")?.textContent ?? "",
    block,
  );
  assert.equal(result.ok, true);
  assert.ok(result.slider);
  assert.deepEqual(result.slider.values, [1, 2, 3, 4, 5]);
  assert.equal(result.slider.defaultValue, 2);
  assert.equal(result.frames.length, 5);
  assert.equal(getPythonWorkerMessageCount(), 1);

  mountPythonExecutionResult(block, result);

  const sliderInput = block.querySelector<HTMLInputElement>("input.elef-python-slider");
  const valueOutput = block.querySelector<HTMLElement>("output.elef-python-slider-value");
  const frames = [...block.querySelectorAll<HTMLElement>(".elef-python-frame")];
  assert.ok(sliderInput);
  assert.ok(valueOutput);
  assert.equal(frames.length, 5);
  assert.equal(valueOutput.textContent, "2");
  assert.equal(frames[1]?.hidden, false);
  assert.equal(frames[3]?.hidden, true);

  // Scrubbing the slider must swap frames synchronously with zero worker messages.
  resetPythonWorkerMessageCount();
  sliderInput.value = "4";
  const inputEvent = document.createEvent("Event");
  inputEvent.initEvent("input", true, true);
  sliderInput.dispatchEvent(inputEvent);

  assert.equal(getPythonWorkerMessageCount(), 0);
  assert.equal(valueOutput.textContent, "4");
  assert.equal(frames[1]?.hidden, true);
  assert.equal(frames[3]?.hidden, false);
  assert.match(frames[3]?.textContent ?? "", /active=4/);

  // Validate keyword min/max arguments.
  const kwSlider = await runPythonCode(
    'import elef\ns = elef.slider("Slope", min=10, max=12, step=1, value=11)\nprint(f"s={s}")',
    block,
  );
  assert.equal(kwSlider.ok, true);
  assert.deepEqual(kwSlider.slider?.values, [10, 11, 12]);
  assert.equal(kwSlider.slider?.min, 10);
  assert.equal(kwSlider.slider?.max, 12);
  assert.equal(kwSlider.slider?.defaultValue, 11);

  // Validate >25 step rejection and >1 slider rejection in v0.
  const tooManySteps = await runPythonCode(
    'import elef\nk = elef.slider("Count", 1, 30, step=1)',
    block,
  );
  assert.equal(tooManySteps.ok, false);
  assert.match(tooManySteps.error ?? "", /at most 25 steps/);

  const twoSliders = await runPythonCode(
    'import elef\na = elef.slider("A", 1, 3)\nb = elef.slider("B", 1, 3)',
    block,
  );
  assert.equal(twoSliders.ok, false);
  assert.match(twoSliders.error ?? "", /Only one elef\.slider is supported per block/);
});

test("in-memory cache deduplicates identical runs across trailing-newline differences until force is requested", async () => {
  clearPythonExecutionCache();
  useOfflineWorkerForTests();
  resetPythonWorkerMessageCount();
  const { root } = setupDom("");

  const code = "print(21 * 2)";
  const r1 = await runPythonCode(code, root);
  const r2 = await runPythonCode(`${code}\n`, root);
  assert.equal(r1.frames[0]?.stdout, "42\n");
  assert.equal(r2.frames[0]?.stdout, "42\n");
  assert.equal(getPythonWorkerMessageCount(), 1);

  const r3 = await runPythonCode(code, root, { force: true });
  assert.equal(r3.frames[0]?.stdout, "42\n");
  assert.equal(getPythonWorkerMessageCount(), 2);
});

test("worker timeout terminates a hung block after the timeout and recovers for subsequent blocks", async () => {
  clearPythonExecutionCache();
  setPythonExecutionTimeoutForTests(35);
  const { root } = setupDom(`<div class="elef-python-block"><div class="elef-python-output"></div></div>`);
  const block = root.querySelector(".elef-python-block") as HTMLElement;

  try {
    setPythonExecutorForTests(async (code) => {
      if (code.includes("while True")) {
        return await new Promise(() => {
          // Hang indefinitely to trigger timeout recovery.
        });
      }
      return {
        ok: true,
        frames: [{ value: null, stdout: "recovered\n", figuresSvg: [], dataframeHtml: null }],
        slider: null,
        error: null,
      };
    });

    const timedOut = await runPythonCode("while True:\n  pass", block);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.error, "Execution timed out after 35ms.");
    mountPythonExecutionResult(block, timedOut);
    assert.ok(block.classList.contains(PYTHON_ERROR_CLASS));
    assert.match(block.textContent ?? "", /Execution timed out after 35ms/);

    const nextRun = await runPythonCode("print('recovered')", block);
    assert.equal(nextRun.ok, true);
    assert.equal(nextRun.frames[0]?.stdout, "recovered\n");
  } finally {
    setPythonExecutorForTests(null);
    setPythonExecutionTimeoutForTests(10_000);
  }
});

test("Python plots are rendered as inert blob images and Python tables are sanitized", () => {
  const { document } = setupDom("");

  const root = document.getElementById("root") as unknown as HTMLElement;
  const block = document.createElement("div") as unknown as HTMLElement;
  block.className = "elef-python-block";
  block.innerHTML = '<div class="elef-python-output"></div>';
  root.appendChild(block);
  mountPythonExecutionResult(block, {
    ok: true,
    frames: [{
      value: null,
      stdout: "",
      figuresSvg: ['<svg onload="alert(1)"><script>alert(2)</script><foreignObject><iframe></iframe></foreignObject></svg>'],
      dataframeHtml: null
    }],
    slider: null,
    error: null
  });
  const plot = block.querySelector<HTMLImageElement>("img.elef-python-svg");
  assert.ok(plot);
  assert.match(plot.getAttribute("src") || "", /^blob:/);
  assert.equal(block.querySelector("svg, script, iframe"), null);

  const dirtyTable = `<table class="dataframe" onclick="evil()"><thead><tr style="text-align: right;"><th>col</th></tr></thead><tbody><tr><td style="background:url(javascript:alert(1))">val<script>evil()</script></td></tr></tbody></table>`;
  const cleanTableFrag = sanitizePythonTable(dirtyTable, document);
  const holder = document.createElement("div");
  holder.appendChild(cleanTableFrag);
  assert.ok(!holder.innerHTML.includes("<script"));
  assert.ok(!holder.innerHTML.includes("onclick"));
  assert.ok(!holder.innerHTML.includes("javascript:"));
  assert.ok(holder.querySelector("table.dataframe"));
});

test("Python execution fails closed when a worker URL exists but Worker is unavailable", async () => {
  const { document, root } = setupDom("");
  const importmap = document.createElement("script");
  importmap.type = "importmap";
  importmap.textContent = JSON.stringify({ imports: { "@elef/client/python-worker": "/assets/python-worker.js" } });
  document.head.appendChild(importmap);
  const originalWorker = globalThis.Worker;
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: undefined });
  clearPythonExecutionCache();
  setPythonExecutorForTests(null);
  resetPythonWorkerMessageCount();

  try {
    assert.equal(pythonWorkerUrl(), "https://elef.test/assets/python-worker.js");
    const result = await runPythonCode("print('must not run on the main thread')", root);
    assert.equal(result.ok, false);
    assert.equal(result.error, "Python worker isolation is unavailable.");
    assert.equal(getPythonWorkerMessageCount(), 0);
  } finally {
    Object.defineProperty(globalThis, "Worker", { configurable: true, value: originalWorker });
  }
});

test("Python code is size-limited before crossing the worker boundary", async () => {
  const { root } = setupDom("");
  clearPythonExecutionCache();
  setPythonExecutorForTests(null);
  resetPythonWorkerMessageCount();

  const result = await runPythonCode("x".repeat(1_000_001), root);

  assert.equal(result.ok, false);
  assert.equal(result.error, "Python code exceeds the 1 MB execution limit.");
  assert.equal(getPythonWorkerMessageCount(), 0);
});
