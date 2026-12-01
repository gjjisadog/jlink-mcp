// Kept in the standalone bundle so the offline Windows package serves the same page.
export const watchPage = String.raw`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>J-Link · 调试观测</title><style nonce="__NONCE__">
:root{color-scheme:dark;--bg:#13171a;--box:#1b2024;--line:#384147;--text:#edf2f4;--mute:#a4afb5;--accent:#80dfba}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 system-ui,sans-serif}
main{max-width:880px;margin:auto;padding:22px clamp(12px,4vw,32px)}header,.bar,.row,.device,form{display:flex;align-items:center;gap:10px}
header,.bar,.device{justify-content:space-between}.brand{font:700 12px ui-monospace,monospace;letter-spacing:.12em;color:var(--accent)}
h1{font-size:24px;letter-spacing:-.04em;margin:4px 0 12px}h2,summary{font-size:15px;font-weight:650;margin:0}summary{cursor:pointer}
.device,section,details{background:var(--box);border:1px solid var(--line);border-radius:9px;padding:14px;margin:12px 0}
.device{flex-wrap:wrap}.device strong{font:600 14px ui-monospace,monospace}.state{white-space:nowrap;color:var(--mute)}
.state:before{content:"";display:inline-block;width:8px;height:8px;margin-right:7px;background:currentColor;border-radius:50%}.running{color:var(--accent)}.halted{color:#f2c67d}
button,input,select{font:inherit;color:var(--text);border:1px solid #4b575e;background:#232a2f;border-radius:5px;padding:6px 9px}
button,select{cursor:pointer}button:hover{border-color:var(--accent)}:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
form{gap:5px;margin:12px 0;flex-wrap:wrap}input{min-width:80px;flex:1;background:var(--bg);font-family:ui-monospace,monospace}.add{background:var(--accent);border-color:var(--accent);color:#10291f;font-weight:650}
.sub,.note,time{color:var(--mute);font-size:12px;overflow-wrap:anywhere}.note{margin-top:6px}.error{color:#f1b78d}
.row{border-top:1px solid var(--line);padding:11px 0;align-items:start;justify-content:space-between}.row>div{min-width:0}
code,.value,.registers b{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;overflow-wrap:anywhere}.value{color:var(--accent);font-size:17px;white-space:pre-wrap}.remove{font-size:16px;line-height:1;padding:4px 7px}
.registers{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:1px;margin-top:10px;background:var(--line)}.registers div{background:var(--box);padding:6px}.registers span{color:var(--mute);display:block;font-size:11px}.registers b{font-size:13px;font-weight:500}
@media(max-width:360px){main{padding:12px 8px}section,details,.device{padding:10px}form input{width:40%}}
</style></head><body><main>
<header><div><div class="brand">J-LINK MCP</div><h1>调试观测</h1></div><button id="pause" type="button" aria-pressed="false">暂停刷新</button></header>
<div class="device"><strong id="device">目标设备</strong><span id="state" class="state" role="status">连接中</span></div>
<div id="channel" class="note" role="status"></div>
<section><div class="bar"><h2>观测列表</h2><time id="clock"></time></div>
<form id="form"><select id="kind" aria-label="观测类型"><option value="var">变量</option><option value="svd">外设寄存器</option></select>
<input id="name" aria-label="观测项名称" placeholder="如 motor_speed" maxlength="128" autocomplete="off" spellcheck="false" required><button class="add">添加</button></form>
<div id="feedback" class="note error" role="status"></div><div id="items"></div></section>
<details open><summary>CPU 寄存器</summary><div id="regtime" class="note">等待停机采样</div><div id="regs" class="registers"></div></details>
</main><script nonce="__NONCE__">
const el = id => document.getElementById(id);
const token = location.hash.slice(1);
const watches = new Map();
const stamp = n => new Date(n).toLocaleTimeString("zh-CN",{hour12:false});
let paused = false, timer, busy = false, session, regTime, lastSample, refreshError = "";
function node(tag, text, cls) {
  const n = document.createElement(tag); n.textContent = text;
  if (cls) n.className = cls;
  return n;
}
function draw() {
  const list = el("items");
  if (!watches.size) { list.replaceChildren(node("div","输入全局变量、结构体成员或外设寄存器名称。","sub")); return; }
  for (const [key,w] of watches) {
    if (!w.row) {
      const row = node("div","","row"), body = node("div","");
      body.append(node("code",w.name), w.valueEl = node("div","","value"), w.noteEl = node("div","","sub"));
      const remove = node("button","×","remove"); remove.setAttribute("aria-label","移除 " + w.name);
      remove.onclick = () => { watches.delete(key); row.remove(); draw(); };
      row.append(body,remove); w.row = row;
      if (list.firstChild && !list.querySelector(".row")) list.replaceChildren();
      list.append(row);
    }
    w.valueEl.textContent = w.value ?? "—";
    const error = refreshError || w.error;
    w.noteEl.textContent = [w.time ? "采样于 " + stamp(w.time) : "", error || (!w.time ? "等待采样" : "")].filter(Boolean).join(" · ");
    w.noteEl.className = error ? "sub error" : "sub";
  }
}
function schedule(ms=500) { clearTimeout(timer); if (!paused && !document.hidden) timer = setTimeout(poll,ms); }
async function poll() {
  if (busy || paused || document.hidden || !token) return;
  busy = true;
  try {
    const query = new URLSearchParams();
    for (const w of watches.values()) query.append(w.kind,w.name);
    const r = await fetch("/sample?" + query,{headers:{Authorization:"Bearer " + token}});
    if (r.status === 429) return;
    if (!r.ok) throw new Error(r.status === 403 ? "会话链接已失效，请重新打开观测页" : "采样失败 · " + r.status);
    const s = await r.json();
    if (paused) return;
    refreshError = "";
    if (session !== s.session) {
      for (const w of watches.values()) { delete w.value; delete w.time; delete w.error; }
      el("regs").replaceChildren(); regTime = undefined; session = s.session;
    }
    el("device").textContent = s.device && s.device !== "Unspecified" ? s.device : "尚未指定目标";
    const st = s.gdb.targetState; el("state").className = "state " + st;
    el("state").textContent = ({unknown:"GDB 未连接",running:"运行中",halted:"已停机"})[st];
    el("channel").textContent = s.channel || (s.gdb.elfFile ? "ELF · " + s.gdb.elfFile.split(/[\\/]/).pop() : "观测变量前，请用 gdb_load 加载匹配的 ELF");
    for (const v of s.values) {
      const w = watches.get(v.kind + "/" + v.name);
      if (!w) continue;
      if (!v.error) { w.value = v.value; w.time = v.time; }
      w.error = v.error;
    }
    if (s.registers && regTime !== s.registerTime) {
      regTime = s.registerTime;
      el("regs").replaceChildren(...Object.entries(s.registers).map(([k,v]) => {
        const n = node("div",""); n.append(node("span",k),node("b",v)); return n;
      }));
    }
    el("regtime").textContent = [regTime ? "停机采样于 " + stamp(regTime) : "等待停机采样",s.registerError].filter(Boolean).join(" · ");
    lastSample = s.time;
    el("clock").textContent = "刷新于 " + stamp(lastSample);
  } catch(e) {
    refreshError = e.message; el("channel").textContent = refreshError;
    el("state").className = "state"; el("state").textContent = "观测连接中断";
  } finally { busy = false; draw(); schedule(refreshError ? 2000 : 500); }
}
el("form").onsubmit = e => {
  e.preventDefault(); const kind = el("kind").value, name = el("name").value.trim();
  const valid = kind === "var" ? /^[A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*|\[\d+\])*$/ : /^[\w-]+\.[\w.\[\]-]+$/;
  const key = kind + "/" + name;
  const message = !valid.test(name) ? "请检查名称格式" : watches.has(key) ? "观测项已存在" : watches.size >= 16 ? "最多同时观测 16 项" : "";
  el("feedback").textContent = message; if (message) return;
  watches.set(key,{kind,name}); el("name").value = ""; draw(); schedule(0);
};
el("kind").onchange = () => { el("name").placeholder = el("kind").value === "svd" ? "如 UARTE0.ENABLE" : "如 motor_speed"; el("name").focus(); };
el("pause").onclick = () => {
  paused = !paused; el("pause").textContent = paused ? "继续刷新" : "暂停刷新"; el("pause").setAttribute("aria-pressed",String(paused));
  el("clock").textContent = paused ? "刷新已暂停" : lastSample ? "刷新于 " + stamp(lastSample) : ""; schedule(0);
};
document.addEventListener("visibilitychange",() => schedule(0));
draw();
if (token) schedule(0); else { el("state").textContent = "未连接"; el("channel").textContent = "请从 open_watch_dashboard 返回的完整链接打开。"; }
</script></body></html>`;
