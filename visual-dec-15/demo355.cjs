const {chromium}=require(process.cwd()+'/apps/desktop/e2e/node_modules/playwright')
const fs=require('fs'),assert=require('assert/strict')
const base='http://127.0.0.1:4198/documents/'+fs.readFileSync('/tmp/id355','utf8').trim()
const url=base+'/edit?editor_mode=visual&canvas=1'
;(async()=>{
let b=await chromium.launch({executablePath:'/usr/bin/chromium'})
try{
const size={width:1550,height:1180},ctx=await b.newContext({viewport:size,recordVideo:{dir:'/tmp/v-recording',size},permissions:['clipboard-read','clipboard-write']})
const p=await ctx.newPage(),video=p.video(),wait=n=>p.waitForTimeout(n),key=async k=>{await p.keyboard.press(k);await wait(180)},type=t=>p.keyboard.type(t,{delay:110})
p.on('pageerror',console.error)
await p.addInitScript(()=>localStorage.setItem('elef.editor.vim.enabled','true'))
p.on('response',r=>{if(r.status()>=400)console.log('HTTP',r.status(),r.url())});await p.goto(url);await p.locator('[data-paper-ready]').waitFor({timeout:4000})
await p.locator('.cm-content').focus()
await p.evaluate(()=>{
const tag=(css)=>{const t=document.createElement('div');t.style.cssText='position:fixed;pointer-events:none;z-index:99999;'+css;document.body.append(t);return t}
const keys=tag('bottom:32px;left:34px;background:#11252c;color:#b8ffe4;font:22px monospace;padding:14px 22px;border-radius:12px;box-shadow:0 3px 15px #0005')
const dot=tag('width:28px;height:28px;border:3px solid #009889;border-radius:100%;transform:translate(-50%,-50%)')
let last=0
addEventListener('keydown',e=>{if(['Control','Shift'].includes(e.key))return;const now=Date.now();keys.textContent=((now-last>700?'':keys.textContent)+(e.ctrlKey?'Ctrl+':'')+(e.key===' '?'␣':e.key)+' ').slice(-22);last=now},true)
for(let ev of ['pointermove','pointerdown','pointerup'])addEventListener(ev,e=>{dot.style.left=e.clientX+'px';dot.style.top=e.clientY+'px';dot.style.background=e.buttons?'#11bf9b66':'transparent';if(ev==='pointerdown'){keys.textContent=e.detail===2?'Double click':'Click';last=0}if(e.buttons&&ev==='pointermove')keys.textContent='Drag'},true)
})
const read=()=>p.evaluate(()=>{let e=document.querySelector('.source-field').editorController;return [e.value,e.selectionStart,e.selectionEnd]})
let expected=(await read())[0]
async function check(a,b){if(a)expected=expected.replace(a,b);let [s,i,j]=await read();console.log(a,i,j,s.slice(i,i+18));assert.equal(s,expected);await wait(500)}
async function point(word,end=false){return p.evaluate(([w,end])=>{
const walker=document.createTreeWalker(document.querySelector('.cm-content'),4)
while(walker.nextNode()){const n=walker.currentNode,i=n.textContent.indexOf(w);if(i<0)continue;let r=new Range();r.setStart(n,i);r.setEnd(n,i+w.length);let q=r.getBoundingClientRect();return [end?q.right-1:q.left+1,q.y+q.height/2]}
throw Error('missing '+w)},[word,end])}
async function click(w){let xy=await point(w);await p.mouse.move(...xy,{steps:10});await p.mouse.click(...xy,{delay:170});await wait(320)}
await key('Escape');await type('ggA');await type(' at dawn');await key('Escape');await check('clock','clock at dawn')
await type('4jA');await type(' log');await key('Escape');await check('Field kit','Field kit log')
await click('Linen');await type('ciw');await type('Blue');await key('Escape');await check('Linen','Blue')
await click('hours');await key('ArrowDown');await key('End');await key('Escape');await type('$r5');await check('12','15')
await type('G');await wait(850);await type('kA');await type(' Again.');await key('Escape');await check('dark.','dark. Again.')
await type('ggjj');await wait(500);await wait(650)
await p.mouse.move(...await point('quiet morning '));await p.mouse.down();await p.mouse.move(...await point('quiet morning ',true),{steps:30});await wait(550);await p.mouse.up();console.log('drag',await read());await key('Delete');await check('quiet morning ','')
await key('Escape');await type('u');await check('A at','A quiet morning at')
await key('Control+r');await check('quiet morning ','')
await type('u');await check('A at','A quiet morning at')
await click('Brass');await type('yyjp');await check('- Blue notebook','- Blue notebook\n- Brass compass')
await type('u');await check('- Blue notebook\n- Brass compass','- Blue notebook')
await click('Pocket');await type('i');await wait(400)
await p.mouse.move(...await point('Pocket'));await p.mouse.down();await p.mouse.move(...await point('Pocket',true),{steps:25});await wait(450);await p.mouse.up()
await key('Control+c');assert.equal(await p.evaluate(()=>navigator.clipboard.readText()),'Pocket')
await key('ArrowRight');await key('End');await type(' / ');await key('Control+v');await check('Pocket watch','Pocket watch / Pocket')
await key('Escape');await type('gg');await wait(1800);await p.reload();await wait(1100);await check()
await ctx.clearCookies();await p.evaluate(()=>localStorage.clear());await p.reload();await wait(900);await check();await ctx.close();console.log('video',await video.path())
}finally{await b.close()}
})()
