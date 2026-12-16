# Run from the PR root with a disposable test server on 4198 and matching SQLite database.
set -eu
export ELEF_USE_SQLITE=1
test ! -e apps/web/test/performance/large-paper.mjs
export ELEF_SQLITE_DATABASE=/tmp/elef-paper-dec.sqlite3 CHROMIUM=/usr/bin/chromium PAPER_ORIGIN=http://127.0.0.1:4198 PAPER_REPORT=/tmp/large-paper.json
sed 's/paragraph \* 20/paragraph * 30/; /const opens =/i\    if (!index) continue
/const element = view.contentDOM/a\      const probe = document.createElement("p"); probe.style.cssText="width:178mm;font:18px/1.6 var(--oradia-sans);white-space:normal;visibility:hidden;position:absolute";probe.textContent=target.text;document.body.append(probe);const height=probe.getBoundingClientRect().height;probe.remove()
s/return { length: editor/return { height, prosePages: Math.floor(height*1000*25.4\/(265*96)), length: editor/' apps/web/test/performance/paper.mjs > apps/web/test/performance/large-paper.mjs
trap 'rm -f apps/web/test/performance/large-paper.mjs' EXIT
node apps/web/test/performance/large-paper.mjs
