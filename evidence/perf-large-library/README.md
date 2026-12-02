# Synthetic caret synchronization evidence

The paired images summarize five runs of the existing client editor benchmark:

- Command: `npm test --prefix packages/client`
- Fixture: 200 intra-block caret steps over a projection with 50 rendered blocks.
- Before: the test replays the pre-change unthrottled loop, performing 200 math and 200 inline syncs for 200 caret steps.
- After: the current implementation performs one math and one inline sync for those same 200 steps.
- Median measured loop time: 24.67 ms before replay; 15.37 ms after (about 38% lower in this Node/V8 run).

The operation counts are deterministic. Wall times are machine and runtime dependent; this is a focused synthetic editor benchmark, not an end-to-end user latency claim.
