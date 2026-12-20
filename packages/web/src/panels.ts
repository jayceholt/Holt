import type { Context } from "./ui.js";
import type { Panel } from "./details.js";
import { icon } from "./art.js";
import { btn, esc, key, modes, engines, tabs, empty, sessionName, taskTitle } from "./ui.js";

export function prefs(ctx:Context,pick=false):Panel {
  const d=ctx.draft;
  const choices=Object.entries(modes).map(([id,label],i)=>`<label class="opt">
    <input type="radio" name="intent" value="${id}" ${(pick?"task":d.intent)===id?"checked":""}>
    <span><b>${label}</b><small>${["根据内容决定直接回答还是交给后台。","只把消息留在当前对话。","新建一项后台任务，独立跟踪进度。"][i]}</small></span></label>`);
  const options=ctx.db.nodes.map(n=>`<option value="${esc(n.nodeId)}" ${n.nodeId===d.nodeId?"selected":""} ${n.status==="online"&&n.engines.length?"":"disabled"}>${esc(n.label)}${n.status==="offline"?"（离线）":n.status==="degraded"?"（连接不稳）":!n.engines.length?"（无引擎）":""}</option>`);
  return {title:pick?"选择执行设备":"调度方式",body:`<div class="stack">
    <div class="stack" ${pick?"hidden":""}>${choices.join("")}</div>
    <div class="stack" id="taskPrefs">
      <label class="form">执行设备<select id="host" class="field"><option value="">自动选择在线设备</option>${options.join("")}</select></label>
      <label class="form" id="toolField">执行引擎<select id="engine" class="field"></select></label>
    </div><div class="small muted">仅对下一条消息生效。指定设备会新建后台任务。</div></div>`,
    actions:btn("close","取消")+btn("applyPrefs","应用","primary")};
}
export function refreshPrefs(ctx:Context){
  const host=document.querySelector<HTMLSelectElement>("#host")!;
  const n=ctx.db.nodes.find(n=>n.nodeId===host.value);
  document.getElementById("taskPrefs")!.hidden=document.querySelector<HTMLInputElement>("input[name=intent]:checked")!.value==="chat";
  document.getElementById("toolField")!.hidden=!n;
  document.getElementById("engine")!.innerHTML='<option value="">自动选择工具</option>'+
    (n?.engines.map(e=>`<option value="${e}" ${e===ctx.draft.engine?"selected":""}>${engines[e]}</option>`).join("")??"");
}
export function settings(ctx:Context,remember:boolean):Panel{
  const http=location.protocol.startsWith("http");
  return {title:"工作区设置",body:`<div class="stack">
    <div class="settings-line"><b>外观</b>${tabs("setTheme",{system:"跟随系统",light:"浅色",dark:"深色"},ctx.theme)}</div>
    <div class="line"></div><div class="settings-line"><b>当前模式</b><span class="quiet">${ctx.live?"同站点调度服务":"本地演示"}</span></div>
    <p class="note">${ctx.live?"请求只发送到当前站点。真实操作由服务端校验身份和权限。":"本地演示使用示例数据和关键词分流，附件只显示文件名。点「演示下一步」模拟执行结果。"}${http?"":" 服务模式需在提供 /v1 接口的站点下打开。"}</p>
    ${!ctx.live?`<label class="opt"><input type="checkbox" id="remember" ${remember?"checked":""}><span>在此浏览器保存演示进度<small>默认只在当前标签页保留。开启后会保存演示对话、任务和审批记录。</small></span></label>`:""}
    ${http?btn("changeMode",ctx.live?"切回本地演示":"连接同站点服务","plain","route"):""}
    <div class="line"></div>
    <div class="settings-line"><span>搜索工作区</span><kbd>Ctrl / ⌘ + K</kbd></div>
    <div class="settings-line"><span>在输入框中换行</span><kbd>Shift + Enter</kbd></div>
    ${btn("log","功能与接口记录","plain","book")}</div>`,
    actions:(!ctx.live?btn("resetCheck","重置演示","ghost neg","restore")+'<span class="spacer"></span>':"")+btn("close","完成","primary")};
}
export function matches(ctx:Context,text:string,onlySessions:boolean){
  const q=text.toLowerCase().trim();
  const db=ctx.db;
  const out:string[]=[];
  function item(act:string,id:string,sym:string,title:string,byline:string){
    out.push(`<button data-act="${act}" ${key(id)} class="unit"><span class="tile">${icon(sym)}</span>
      <span class="grow"><b class="clip">${esc(title)}</b><small class="clip">${esc(byline)}</small></span>${icon("right","sm muted")}</button>`);
  }
  const has=(...strings:(string|undefined)[])=>strings.some(s=>s?.toLowerCase().includes(q));
  if(!onlySessions&&!q){
    item("new","","compose","新建会话","开始新的对话");
    item("tasks","","tasks","任务中心","搜索任务和进度");
    item("approvals","","shield","待我审批","确认需要授权的操作");
  }
  for(const s of db.sessions){
    if(out.length>=100)break;
    const hit=s.messages.find(m=>has(m.text));
    const name=sessionName(ctx,s);
    if(hit||has(name))item("session",s.sessionId,"chat",name,"会话 · "+(hit?.text||s.messages.at(-1)?.text||s.title));
  }
  if(!onlySessions&&q){
    for(const t of db.tasks){
      if(has(t.title,t.goal,t.taskId,t.summary))item("task",t.taskId,"tasks",taskTitle(t),"任务 · "+(t.summary||t.taskId));
      for(const uri of t.artifactRefs)if(has(uri))item("artifact",uri,"doc",uri.split("/").at(-1)!,"成果 · "+taskTitle(t));
    }
    for(const n of db.nodes)if(has(n.label,n.nodeId,...n.engines))item("device",n.nodeId,"pc",n.label,"设备");
  }
  return out.slice(0,100).join("")||empty("没有匹配结果","试试更短的关键词。");
}
