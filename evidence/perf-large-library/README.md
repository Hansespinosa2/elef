# Synthetic caret synchronization evidence

The paired images summarize five runs of the existing client editor benchmark:

- Command: `npm test --prefix packages/client`
- Fixture: 200 intra-block caret steps over a projection with 50 rendered blocks.
- Before: the test replays the pre-change unthrottled loop, performing 200 math and 200 inline syncs for 200 caret steps.
- After: the current implementation performs one math and one inline sync for those same 200 steps.
- Median measured loop time: 24.67 ms before replay; 15.37 ms after (about 38% lower in this Node/V8 run).

The operation counts are deterministic. Wall times are machine and runtime dependent; this is a focused synthetic editor benchmark, not an end-to-end user latency claim.

## Large-document open calibration

- Command: `ELEF_USE_SQLITE=1 ELEF_PERF_MODE=calibrate ELEF_PERF_SOURCE=test/fixtures/performance/elef-visual-100-mixed.md bin/rails test test/performance/visual_pages_test.rb`
- Fixture: 107,065-byte mixed Markdown document; 3 matched runs on each checkout.
- Baseline: `origin/dev`, median settle/editable time 2.628 s.
- Feature: median settle/editable time 2.490 s.
- Both checkouts produced 96 pages and 14,598 DOM nodes on local Chrome 158.

This local Chrome differs from the frozen Chrome for Testing 152 reference layout, so the timings are a same-machine comparison, not the reference CI budget result. The repository's 97-page reference assertion remains unchanged and is checked in CI on the pinned browser.
