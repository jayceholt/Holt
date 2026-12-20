import type { AttachmentRef, TaskStatus, WorkerEngine } from "@holt/contracts";
import type { Approval, Connection, Intent, Session, Task, Workspace } from "./model.js";
import { avatar, icon, logo, navIcon } from "./art.js";

export const esc = (input:unknown) => String(input??"").replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;").replaceAll('"',"&quot;").replaceAll("'","&#39;");
export const key = (id:string) => `data-id="${esc(id)}"`;
export const btn = (act:string,text:string,cls="plain",name="",id="",attrs="") =>
  `<button class="${cls}" data-act="${act}" ${key(id)} ${attrs}>${name?icon(name,"sm"):""}${text}</button>`;
export const ib = (act:string,name:string,label:string,id="",cls="") =>
  btn(act,icon(name),"icobtn "+cls,"",id,`title="${esc(label)}" aria-label="${esc(label)}"`);
export const link=(act:string,text:string,id="")=>btn(act,text+icon("right","sm"),"link","",id);
export const tabs=(act:string,labels:Record<string,string>,current:string)=>
  `<div class="tabs">${Object.entries(labels).map(([k,v])=>btn(act,v,"","",k,`aria-pressed="${current===k}"`)).join("")}</div>`;
export const empty=(title:string,hint:string,call="")=>`<div class="zero">${icon("layers","xl")}<h3>${title}</h3><p>${hint}</p>${call}</div>`;
export const active=(t:Task)=>t.status==="running"||t.status==="queued";
export const openApproval=(a:Approval)=>!a.decision&&!a.withdrawn&&(a.expiresAt==null||a.expiresAt>Date.now());
export const engines={codex:"Codex",pi:"Pi",agy:"Antigravity"};
export const modes={auto:"自动调度",chat:"仅聊天",task:"派发任务"};
export const titles={home:"工作台",tasks:"任务中心",approvals:"待我审批",devices:"我的设备",files:"成果库",chat:"新建会话",docs:"功能与接口"};
const symbols={queued:"clock",running:"load",waiting_approval:"shield",done:"done",failed:"warn",cancelled:"stop"};
const labels:Record<TaskStatus,string>={queued:"排队中",running:"运行中",waiting_approval:"待审批",done:"已完成",failed:"失败",cancelled:"已取消"};
export const shortcuts=[
  ["code","审查代码","帮我审查 Holt 最近的代码改动，列出需要优先处理的问题。"],
  ["doc","整理周报","根据本周的任务记录整理开发周报，分成已完成、风险和下周计划。"],
  ["pulse","巡检服务器","检查云服务器的磁盘空间和服务状态，只读检查，给我一份报告。"],
] as const;
export type Page=keyof typeof titles;
export type Theme="system"|"light"|"dark";
export interface Draft {
  text:string; intent:Intent; nodeId:string; engine?:WorkerEngine; target?:string;
  files:AttachmentRef[]; messageId?:string; receivedAt?:number;
}
export const fresh=():Draft=>({text:"",intent:"auto",nodeId:"",files:[]});
export interface Context {
  db:Workspace; live:boolean; page:Page; id:string; filter:string; query:string;
  draft:Draft; conn:Connection; theme:Theme; sending:boolean; pins:string[]; names:Map<string,string>;
}
export const taskTitle=(t:Task)=>t.title||t.goal;
export const label=(db:Workspace,id:string)=>db.nodes.find(n=>n.nodeId===id)?.label||id;
export const sessionName=(ctx:Context,s:Session)=>ctx.names.get(s.sessionId)||s.title||"未命名会话";
export const hhmm=(at:number)=>new Date(at).toLocaleTimeString("zh-CN",{hour12:false,hour:"2-digit",minute:"2-digit"});
function relative(at:number){
  const minutes=Math.floor((Date.now()-at)/60000);
  if(minutes<1)return "刚刚";
  if(minutes<60)return minutes+" 分钟前";
  if(minutes<1440)return Math.floor(minutes/60)+" 小时前";
  return new Date(at).toLocaleDateString("zh-CN",{month:"numeric",day:"numeric"});
}
export function sidebar(ctx:Context){
  const {db,page,pins}=ctx;
  const items=[["home","home"],["tasks","tasks"],["approvals","shield"],["devices","pc"],["files","folder"]] as const;
  const waiting=db.approvals.filter(openApproval).length;
  const recent=[...db.sessions].sort((a,b)=>Number(pins.includes(b.sessionId))-Number(pins.includes(a.sessionId)));
  const shortcut=navigator.platform.includes("Mac")?"⌘ K":"Ctrl K";
  return `<div class="side-wrap">
    <div class="brand"><button class="wordmark" data-act="home">${logo}Holt</button>${ib("menu","panel","收起侧栏")}</div>
    <button class="lookup" data-act="search">${icon("search")}<span class="grow">搜索</span><kbd>${shortcut}</kbd></button>
    <button class="nav nav-new" data-act="new">${icon("compose")}新建会话</button>
    <nav class="navset">${items.map(([k,sym])=>`<button class="nav ${k===page?"active":""}" data-act="${k}" ${k===page?'aria-current="page"':""}>${navIcon(sym)}<span class="grow">${titles[k]}</span>
      ${k==="approvals"&&waiting?'<span class="count">'+waiting+'</span>':k==="tasks"?'<span class="number">'+db.tasks.filter(active).length+'</span>':""}</button>`).join("")}</nav>
    <div class="history"><div class="row spread history-label">最近会话${ib("search","more","查看所有会话","sessions")}</div>
    ${recent.slice(0,10).map(s=>{
      const title=esc(sessionName(ctx,s));
      return `<button class="recent ${ctx.id===s.sessionId&&page==="chat"?"active":""}" title="${title}" data-act="session" ${key(s.sessionId)}>${icon(pins.includes(s.sessionId)?"pin":s.channel==="feishu"?"plane":"chat")}<span class="clip">${title}</span></button>`;
    }).join("")||'<p class="small muted">还没有会话</p>'}</div>
    <div class="profile-area"><button class="profile" data-act="settings">${avatar}<span class="grow"><b>${ctx.live?"个人工作区":"Jayce Holt"}</b><small>${ctx.live?"服务模式":"个人工作区"}</small></span>${icon("gear")}</button></div>
  </div>`;
}
export function header(ctx:Context){
  const {db,page,id,conn}=ctx;
  const s=page==="chat"&&db.sessions.find(x=>x.sessionId===id);
  const text=!ctx.live?"本地演示":conn==="online"?"已连接":conn==="connecting"?"连接中":"已断开";
  return `<div class="row grow">${ib("menu","panel","打开侧栏","","bar-menu")}<span class="page-title clip">${s?esc(sessionName(ctx,s)):titles[page]}</span>${s?ib("rename","more","会话选项",s.sessionId):""}</div>
    <div class="row bar-tools">${btn("settings",`<i class="dot ${!ctx.live?"off":conn==="online"?"on":"failed"}"></i><span>${text}</span>`,"env")}
    ${ib("reload","restore","刷新工作区","","reload")}
    <span class="sep"></span>${ib("theme",ctx.theme==="dark"?"moon":ctx.theme==="light"?"sun":"uni","切换外观")}
    ${btn("docs",'<span>功能与接口</span>',"ghost book","book","",'aria-label="功能与接口"')}</div>`;
}
export function composer(ctx:Context){
  const d=ctx.draft, t=ctx.db.tasks.find(t=>t.taskId===d.target);
  const choice=d.nodeId?label(ctx.db,d.nodeId)+(d.engine?" · "+engines[d.engine]:""):modes[d.intent];
  const chip=(label:string,act:string,id:string)=>`<span class="pill ${act==="untarget"?"target":""}">${icon(act==="untarget"?"route":"doc","sm")}<span class="clip">${esc(label)}</span>${btn(act,"","","close",id,'aria-label="移除"')}</span>`;
  return `<div class="composer"><div class="picks">${t?chip("补充给「"+taskTitle(t)+"」","untarget",""):""}${d.files.map((f,i)=>chip(f.name||"附件","remove",String(i))).join("")}</div>
    <textarea id="compose" maxlength="8000" aria-label="发送给 Holt" placeholder="${t?"补充这项任务的要求…":ctx.id?"继续对话，或交代一项新任务…":"给 Holt 发消息，或交代一项任务…"}" ${ctx.sending?"readonly":""}>${esc(d.text)}</textarea>
    <div class="row compose-foot">${ib("attach","plus",ctx.live?"添加附件":"添加附件，仅显示文件名")}
    ${t?`<span class="modepick clip">${esc(label(ctx.db,t.nodeId))} · ${engines[t.engine]}</span>`:btn("prefs",`<span class="clip">${esc(choice)}</span>${icon("down","chev")}`,"ghost modepick",d.nodeId?"pc":d.intent==="chat"?"chat":"route")}
    <span class="spacer"></span>
    ${!t&&!d.nodeId&&d.intent!=="chat"?btn("pickDevice","选择设备","ghost pickdevice","pc"):""}
    ${btn("send",icon(ctx.sending?"load":"up",ctx.sending?"spin":"lg"),"send","","",'aria-label="发送" title="发送（回车）"'+(ctx.sending?" disabled":""))}</div></div>`;
}
const quick=()=>`<div class="row shortcuts wrap">${shortcuts.map(([s,title],i)=>btn("quick",title,"shortcut",s,String(i))).join("")}</div>`;
const rowState=(t:Task)=>icon(symbols[t.status],t.status==="running"?"spin":"");
export const state=(t:Task)=>`<span class="state ${t.status}">${rowState(t)}${labels[t.status]}</span>`;
function row(t:Task,db:Workspace){
  const approval=db.approvals.find(a=>a.taskId===t.taskId&&openApproval(a));
  const machine=esc(label(db,t.nodeId));
  return `<div class="job">
    <button data-act="task" ${key(t.taskId)} class="job-content" title="${esc(taskTitle(t))}">
      <span class="job-icon ${t.status}">${rowState(t)}</span>
      <span class="grow"><b class="clip">${esc(taskTitle(t))}</b><small class="clip">${esc(t.summary||t.goal)}</small></span>
      <span class="executor clip">${machine}<small class="clip">${engines[t.engine]}</small></span>
      ${!approval?`<span class="result ${t.status}">${labels[t.status]}</span>`:""}
    </button>
    ${approval?btn("approveView","去审批"+icon("right","sm"),"review-link","",approval.approvalId):""}
    <time title="${esc(new Date(t.updatedAt).toLocaleString())}">${relative(t.updatedAt)}</time>
  </div>`;
}
export function rows(ctx:Context,home=false){
  const {db,query,filter}=ctx;
  const list=db.tasks.filter(t=>home||(filter==="all"||(filter==="active"?active(t):filter==="closed"?["failed","cancelled"].includes(t.status):t.status===filter))
    &&[t.title,t.goal,t.taskId,t.summary,label(db,t.nodeId),engines[t.engine]].join(" ").toLowerCase().includes(query.trim().toLowerCase().replace(/^#/,"")));
  const order=(t:Task)=>!home?0:t.status==="waiting_approval"?2:active(t)?1:0;
  list.sort((a,b)=>order(b)-order(a)||b.updatedAt-a.updatedAt);
  return (home?list.slice(0,4):list).map(t=>row(t,db)).join("")||empty(!db.tasks.length?"还没有任务":"没有匹配的任务",!db.tasks.length?"从上方输入框开始，或选择一项快捷指令。":"换一个关键词或状态试试。");
}
export function home(ctx:Context){
  const date=new Date(),hour=date.getHours();
  const greeting=hour<5?"晚上好":hour<11?"早上好":hour<14?"中午好":hour<18?"下午好":"晚上好";
  const online=ctx.db.nodes.filter(n=>n.status==="online").length;
  return `<div class="page home">
    <div class="row spread greeting"><h1>${ctx.live?"今天想做什么？":greeting+"，Jayce"}</h1>
    ${btn("devices",`<i class="dot ${online?"on":"off"}"></i>${online} 台设备在线${icon("right","sm")}`,"availability")}</div>
    ${composer(ctx)}${quick()}
    <section class="feed"><div class="row spread section-head"><h2>任务动态</h2>${link("tasks","全部任务")}</div>
      <div class="jobs">${rows(ctx,true)}</div>
    </section>
  </div>`;
}
export function tasks(ctx:Context){
  return `<div class="page"><div class="pagehead row spread"><h1>任务中心</h1>${btn("newTask","派发任务","primary","plus")}</div>
  <div class="row spread fields">${tabs("filter",{all:"全部",active:"执行中",waiting_approval:"待审批",done:"已完成",closed:"已停止"},ctx.filter)}
    <label class="field search">${icon("search","sm")}<input type="search" id="query" placeholder="搜索任务、工具或设备" value="${esc(ctx.query)}" aria-label="搜索任务或设备"></label></div>
    <div class="jobs" id="results">${rows(ctx)}</div></div>`;
}
function card(t:Task,ctx:Context){
  const id=t.taskId;
  const a=ctx.db.approvals.find(a=>a.taskId===id&&openApproval(a));
  return `<div class="box response">
    <button class="unit" data-act="task" ${key(id)}><span class="grow"><b class="clip">${esc(taskTitle(t))}</b>
    <small class="clip">${esc(label(ctx.db,t.nodeId))} · ${engines[t.engine]}</small></span>${state(t)}</button>
    <div class="current-step">${esc(t.summary)}</div>
    <div class="row actions wrap">${btn("task","任务详情","plain mini","",id)}
      ${t.status==="running"?btn("steer","补充要求","plain mini","edit",id)+(ctx.live?"":btn("advance","演示下一步","primary mini","play",id)):""}
      ${a?btn("approveView","查看审批","primary mini","shield",a.approvalId):""}
      ${["failed","cancelled"].includes(t.status)?btn("retry","重新派发","plain mini","restore",id):""}
      ${t.artifactRefs[0]?btn("artifact","查看成果","plain mini","doc",t.artifactRefs[0]):""}</div></div>`;
}
export function conversation(ctx:Context){
  const s=ctx.db.sessions.find(s=>s.sessionId===ctx.id);
  if(!s)return `<div class="page chat empty">${logo}<h1>${ctx.draft.nodeId?"派给 "+esc(label(ctx.db,ctx.draft.nodeId)):ctx.draft.intent==="task"?"准备派什么任务？":"有什么我能帮忙的？"}</h1>${composer(ctx)}${quick()}</div>`;
  const seen=new Set<string>();
  const messages=s.messages.map((m,i)=>{
    const t=m.taskId?ctx.db.tasks.find(t=>t.taskId===m.taskId&&t.sessionId===s.sessionId):undefined;
    if(m.role==="user")return `<div class="bubble">${t?'<div class="edition">补充给 '+esc(taskTitle(t))+'</div>':""}<div class="flow">${esc(m.text)}</div>
    ${m.attachments?.length?`<div class="small quiet">附件 · ${m.attachments.map(a=>esc(a.name||"文件")).join("、")}</div>`:""}</div>`;
    const taskCard=t&&!seen.has(t.taskId)?card(t,ctx):"";
    if(t)seen.add(t.taskId);
    return `<div class="answer">${logo}<div class="grow"><div class="row"><b>Holt</b><small class="muted">${hhmm(m.timestamp)}</small>${ib("copy","copy","复制回答",String(i),"msg-copy")}</div>
    <div class="flow body-text">${esc(m.text)}</div>${taskCard}</div></div>`;
  }).join("");
  return `<div class="page chat"><div class="messages">${s.channel==="feishu"?'<span class="row small muted">'+icon("plane","sm")+"从飞书接续</span>":""}
    ${messages}${ctx.db.tasks.filter(t=>t.sessionId===s.sessionId&&!seen.has(t.taskId)).map(t=>card(t,ctx)).join("")}
    <div id="stream" class="flow" aria-live="polite" hidden></div></div>
    <div class="chatfoot">${composer(ctx)}<div class="chat-hint">${ctx.live?"":"本地演示 · "}回车发送，Shift + 回车换行</div></div></div>`;
}
