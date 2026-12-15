# Visual authoring implementation plan

## Acceptance

The author edits portable Markdown. Discarding all editor state must preserve the work and its appearance with referenced assets. Use existing directives only. Reopen, undo and keyboard navigation must agree with Source. Expose syntax when the caret enters it. Retain one selection, one Vim instance and one history across mode switches. Preserve the existing save barrier, external conflict behavior, print and export contracts in [architecture](architecture.md).

## Experiments and decision

1. Measure the current editable projection with the frozen mixed and mathematical fixtures. Its page splits, whole-map shifts and DOM replacement require caret reconciliation. Use existing CI results as a comparator and distinguish settled pagination from authoring readiness.
2. Compare the earlier continuous experiment in [#239](https://github.com/Hansespinosa2/elef/pull/239). Preserve the difficult cases including uninterrupted Vim commands, Enter, joins, table geometry and equation edits. Its 284 ms reported stall disqualifies adopting the draft as-is.
3. Prototype a direct CodeMirror surface using the current syntax tree and shared editor. Compare an eager decoration pass with viewport work on the same fixtures. Measure initial cost, redraws and input across a distant jump. Direct decorations must own line breaks and block widgets. Keep callbacks independent of reading layout during a write. Test a slide and a document before expanding either.
4. Reject any approach that requires serializing a second editable tree back into Markdown or reconstructing Vim history. If the direct approach fails, isolate its limiting operation before evaluating an alternate engine. A custom engine must also prove IME, accessibility, bidi, multi-selection and clipboard behavior. Simplify the interaction first, then invest in the necessary engineering.

## Delivery sequence

- In packages/client, bind the authoring surface to the editor state. Let packages/editor-runtime mount it in both hosts. Keep desktop Stable exclusions intact. During comparison retain the legacy projection for its existing consumers and browser contracts. Remove its editing bridge once the replacement passes equivalent coverage and desktop review. Preserve read-only rendering for export and Source preview.
- Prepare the document at open. Share the typography, theme, line width and margins of printed paper. Keep a fixed width and explicit zoom. Omit page hints until page boundaries can be proved. Size empty lines as typographic spacing with reachable cursor positions.
- Decorate headings, emphasis, links, lists, comments, code and images. Reveal only the active syntax. Keep inactive math typeset, expose inline LaTeX in place and show a live rendering beside active display source. Bound work on incomplete input. Test consecutive equations and rapid navigation.
- Edit tables as cells in the same source, with keyboard motion and structural commands producing single undo transactions. Avoid adding arbitrary formatting controls. Test empty and escaped cells, reversed selections, paste, immediate typing after a move and undo across modes.
- Use the same state for slide authoring. Preserve real slide dimensions and existing position semantics. Commit a pointer gesture as one source change. Verify slide navigation, reorder, alignment, overflow and export against the presentation reader.
- Keep host changes thin. Avoid preparing hidden paginated HTML when opening the writing surface. Rebuild the preview on demand and invalidate old responses on edits. Confirm persistence from fresh sessions and no data loss on close.

## Proof and rollback

Use disposable data. Run bin/check quick during development and bin/check affected before handoff. Exercise visual_reveal_test.rb and visual_assists_test.rb plus shared browser scenarios and real desktop Dev on CI. Inspect light and dark screenshots, typography, scroll stability, focus, selection, zoom and keyboard-only completion. Record a complete authoring session including corrections, navigation, persistence and reopen.

Measure p99 navigation to editable, font-ready and typeset content under 5 s on the frozen 100-page math document and a deterministic 1,000-page prose workload. Report sample sizes, machine, page calibration, cache state and worst samples. Measure typing, motion and reveal separately against Source with a provisional 16 ms p95 target. Report event handling separately from frame latency. Verify the resulting text after uninterrupted bursts. Check for delayed rendering during jumps. Native open and autosave timings alone do not prove Visual performance.

Stop promotion on lost input, changed Markdown, stale rendering, failed parity, visible incremental assembly or missed budgets. Revert the affected commits to the last verified green base (starting checkout d46714ec, confirm CI before rollback). No storage migration or release is required.
