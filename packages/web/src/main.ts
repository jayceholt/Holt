import type { ControlPlaneEvent, WorkerEngine } from "@holt/contracts";
import type { Client, Log, Workspace, Intent, SendInput } from "./model.js";
import { createDemoClient, validBranch } from "./demo.js";
import { createHttpClient, isWorkspace } from "./http.js";
import { icon } from "./art.js";
import { guide, type Entry } from "./guide.js";
import { devices, approvals, files, fileRows } from "./library.js";
import { taskDetail, approvalDetail, deviceDetail, type Panel } from "./details.js";
import { prefs, refreshPrefs, settings, matches } from "./panels.js";
import { btn, ib, esc, sidebar, header, conversation, tasks, home, fresh, rows,
  openApproval, sessionName, taskTitle, titles, shortcuts, type Context, type Draft, type Page, type Theme } from "./ui.js";

const el=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const app=el("holt"), main=el("main"),sheet=el<HTMLDialogElement>("sheet"),bar=el("bar");
const live=location.protocol.startsWith("http")&&new URLSearchParams(location.search).get("mode")==="live";
const who=live?"self":"jayceholt";
const records:Entry[]=[];
const log:Log=(method,path,request,result)=>{
  records.unshift({method,path,request:live?null:request,result,at:Date.now()});
  if(records.length>80)records.pop();
};
const STORAGE="holt:web:demo:1";
const store=(name:string,value?:string,session=false)=>{
  try{
    const target=session?sessionStorage:localStorage;
    if(value===undefined)return target.getItem(name);
    if(value==="")target.removeItem(name);else target.setItem(name,value);
    return value;
  }catch{return null}
};
let remember=store("holt:remember")==="yes";
let noticeTimer=0;
function toast(text:string){
  const box=el("toast");box.textContent=text;box.hidden=false;
  clearTimeout(noticeTimer);noticeTimer=window.setTimeout(()=>box.hidden=true,3100);
}
const restored=():Workspace|undefined=>{
  try{
    const raw=store(STORAGE,undefined,!remember);
    if(!raw)return;
    const result:unknown=JSON.parse(raw);
    if(isWorkspace(result))return result;
  }catch{/* invalid snapshot */}
  toast("无法读取旧记录，已恢复初始演示。");
};
const client:Client=live?createHttpClient(log):createDemoClient(log,restored());
const ctx:Context={
  live,page:"home",id:"",draft:fresh(),query:"",filter:"all",db:{tasks:[],nodes:[],sessions:[],approvals:[]},
  conn:"connecting",theme:"system",sending:false,pins:[],names:new Map(),
};
const prefsKey="holt:ui:"+(live?"live":"demo");
try{
  const saved=JSON.parse(store(prefsKey)||"{}");
  if(Array.isArray(saved.pins))ctx.pins=saved.pins.filter((p:unknown)=>typeof p==="string");
  if(Array.isArray(saved.names))ctx.names=new Map<string,string>(saved.names.filter((p:unknown)=>Array.isArray(p)&&p.length===2&&p.every(s=>typeof s==="string")));
}catch{/* Use fresh display preferences. */}
function saveNames(){
  store(prefsKey,JSON.stringify({pins:ctx.pins,names:[...ctx.names]}));
}
function save(){
  if(live)return;
  if(store(STORAGE,JSON.stringify(ctx.db),!remember)==null)toast("当前浏览器未能保存进度，本页仍可继续使用。");
}
function theme(value:string){
  ctx.theme=value==="light"||value==="dark"?value:"system";
  document.documentElement.dataset.theme=ctx.theme;
  store("holt:theme",ctx.theme);
  bar.innerHTML=header(ctx);
}
theme(store("holt:theme")||"system");
const drafts=new Map<string,Draft>();
const streams=new Map<string,{sid:string;text:string}>();
const editors=["home","chat"];
const draftId=()=>ctx.page==="home"?"home":"chat/"+ctx.id;
const session=(id:string)=>ctx.db.sessions.find(s=>s.sessionId===id);
const findTask=(id:string)=>ctx.db.tasks.find(t=>t.taskId===id);
const approval=(id:string)=>ctx.db.approvals.find(a=>a.approvalId===id);
let helpTab="guide",dialogType="",dialogId="",selected=0,working=false,loaded=false;
let artifact:{name:string;text:string}|undefined;
let undoArtifact:(()=>void)|undefined;
const noMatch=()=>toast("记录已变化，请刷新后重试。");
const input=()=>el<HTMLTextAreaElement>("compose");
function expand(){
  const field=input();
  if(!field)return;
  field.style.height="";
  if(field.value)field.style.height=Math.min(185,Math.max(field.offsetHeight,field.scrollHeight))+"px";
}
function focusDraft(){
  const field=input();if(!field)return;
  field.focus({preventScroll:true});field.setSelectionRange(field.value.length,field.value.length);
}
function drawStream(){
  const container=el("stream");
  if(!container)return;
  const end=main.scrollHeight-main.clientHeight-main.scrollTop<70;
  const text=[...streams.values()].filter(x=>x.sid===ctx.id).map(x=>x.text).join("\n\n");
  container.textContent=text;container.hidden=!text;
  if(end)main.scrollTop=main.scrollHeight;
}
function render(next=false){
  const pos=main.scrollTop, bottom=main.scrollHeight-pos-main.clientHeight<64;
  const field=document.activeElement;
  const textInput=field instanceof HTMLTextAreaElement||field instanceof HTMLInputElement?field:null;
  const cursor=textInput&&main.contains(textInput)?[textInput.selectionStart,textInput.selectionEnd] as const:null;
  const before=el("sidebar").querySelector(".history")?.scrollTop||0;
  el("sidebar").innerHTML=sidebar(ctx);
  el("sidebar").querySelector(".history")!.scrollTop=before;
  bar.innerHTML=header(ctx);
  const {page,db,query,filter}=ctx;
  document.title="Holt · "+(page==="chat"&&session(ctx.id)?sessionName(ctx,session(ctx.id)!):titles[page]);
  const views:Record<Page,()=>string>={
    home:()=>home(ctx),chat:()=>conversation(ctx),tasks:()=>tasks(ctx),
    devices:()=>devices(db),approvals:()=>approvals(db,filter),
    files:()=>files(db,query),docs:()=>guide(helpTab,records,live)
  };
  main.classList.remove("enter");
  main.innerHTML=views[page]();
  if(next)main.classList.add("enter");
  expand();drawStream();
  main.scrollTop=page==="chat"&&(next||bottom)?main.scrollHeight:next?0:pos;
  if(!next&&textInput&&cursor){
    const nextField=el<HTMLInputElement>(textInput.id);
    nextField?.focus({preventScroll:true});
    nextField?.setSelectionRange(cursor[0],cursor[1]);
  }
}
function menu(open:boolean){
  app.classList.toggle("open",open);
  el("shield").hidden=!open;
  el("stage").inert=open;
  if(open)el("sidebar").querySelector("button")?.focus();
}
function navigate(page:Page,id="",opts:{replace?:boolean;pop?:boolean;draft?:Draft;focus?:boolean}={}){
  if(working)return;
  sheet.close();menu(false);
  if(editors.includes(ctx.page)) drafts.set(draftId(),ctx.draft);
  if(page==="chat"&&id&&!session(id)){page="home";id=""}
  Object.assign(ctx,{page,id,filter:page==="approvals"?"open":"all",query:""});
  ctx.draft=opts.draft||drafts.get(draftId())||fresh();
  if(ctx.draft.target&&findTask(ctx.draft.target)?.status!=="running")ctx.draft.target=undefined;
  if(!opts.pop){
    const hash="#/"+page+(id?"/"+encodeURIComponent(id):"");
    const method=opts.replace||location.hash===hash?"replaceState":"pushState";
    history[method]({holt:true}, "",hash);
  }
  render(true);
  if(opts.focus)focusDraft();
}
function route(){
  let [,key,raw]=location.hash.split("/");
  let id="";
  try{id=decodeURIComponent(raw||"")}catch{/* unknown link */}
  const page=key&&Object.hasOwn(titles,key)?key as Page:"home";
  navigate(page,page==="chat"?id:"",{pop:true});
}
window.addEventListener("popstate",route);
function panel({title,body,actions}:Panel,type="",id="",drawer=false){
  dialogType=type;dialogId=id;
  sheet.className=drawer?"drawer":"";
  sheet.innerHTML=`<div class="sheet-top"><h2 id="dialogTitle">${esc(title)}</h2>${ib("close","close","关闭")}</div>
    <div class="sheet-content">${body}<p class="form-error" id="sheet-error" role="alert"></p></div>
    ${actions?'<div class="sheet-bottom">'+actions+"</div>":""}`;
  if(!sheet.open)sheet.showModal();
  sheet.querySelector(".sheet-content")!.scrollTop=0;
}
function show(type:string,id:string){
  if(type==="task"){
    const t=findTask(id);
    if(t)return panel(taskDetail(t,ctx.db,live),type,id,true);
  }
  if(type==="approveView"){
    const a=approval(id);
    if(a)return panel(approvalDetail(a,ctx.db,live),type,id,true);
  }
  if(type==="device"){
    const n=ctx.db.nodes.find(x=>x.nodeId===id);
    if(n)return panel(deviceDetail(n,ctx.db),type,id,true);
  }
  noMatch();
}
function showSettings(){panel(settings(ctx,remember),"settings")}
function showSearch(id=""){
  const only=id==="sessions";
  panel({title:only?"全部会话":"搜索工作区",body:`<label class="field">${icon("search")}<input type="search" id="lookup" placeholder="${only?"查找会话或消息":"查找会话、任务、设备或成果"}" aria-label="搜索" autocomplete="off"></label>
    <div id="matches"></div>`,actions:""},"search",id);
  matchSearch();el("lookup").focus();
}
function matchSearch(){
  const box=el("matches");
  box.innerHTML=matches(ctx,el<HTMLInputElement>("lookup").value,dialogId==="sessions");
  selected=0;
  box.querySelector("button")?.classList.add("selected");
}
function rename(id:string){
  const s=session(id);if(!s)return;
  const pinned=ctx.pins.includes(id);
  panel({title:"会话选项",body:`<label class="form">会话名称<input class="field" id="name" maxlength="72" value="${esc(sessionName(ctx,s))}"></label>
    <p class="small muted">名称和置顶设置只保存在此浏览器。</p>`,actions:
    btn("pin",pinned?"取消置顶":"置顶会话","ghost","pin",id)+'<span class="spacer"></span>'+btn("saveName","保存","primary","",id)},"rename",id);
  el<HTMLInputElement>("name").select();
}
function changeMode(){
  const url=new URL(location.href);url.hash="";
  if(live)url.searchParams.delete("mode");else url.searchParams.set("mode","live");
  location.assign(url.href);
}
function error(e:unknown){
  const message=e instanceof Error?e.message:"未能完成操作，请重试。";
  if(sheet.open){el("sheet-error").textContent=message;return}
  const problem=el("problem");problem.hidden=false;
  problem.innerHTML=esc(message)+btn("reload","刷新","plain mini")+(live?btn("changeMode","本地演示","plain mini"):"")+ib("dismiss","close","忽略");
}
let version=0,refreshTimer=0;
async function refresh(){
  const current=++version;
  const result=await client.read();
  if(current!==version)return;
  ctx.db=result;
  if(ctx.draft.target&&findTask(ctx.draft.target)?.status!=="running")ctx.draft.target=undefined;
  el("problem").hidden=true;
  save();
}
function updateSoon(){
  clearTimeout(refreshTimer);
  refreshTimer=window.setTimeout(async()=>{
    if(working){updateSoon();return}
    try{
      await refresh();
      if(ctx.page!=="docs")render();
      if(sheet.open){
        if(dialogType==="approveView"&&(!approval(dialogId)||!openApproval(approval(dialogId)!)))show(dialogType,dialogId);
        if(dialogType==="task"||dialogType==="device")show(dialogType,dialogId);
      }
    }catch(e){error(e)}
  },180);
}
function onEvent(event:ControlPlaneEvent){
  if(!live)return;
  if(event.type==="session.delta"){
    const prev=streams.get(event.turnId);
    streams.set(event.turnId,{sid:event.sessionId,text:(prev?.text||"")+event.delta});
    drawStream();return;
  }
  if(event.type==="session.settled")streams.delete(event.turnId);
  if(event.type==="node.heartbeat"){
    const n=ctx.db.nodes.find(n=>n.nodeId===event.nodeId);
    if(n&&n.status===event.status&&n.engines.join()===event.engines.join()){
      n.lastHeartbeatAt=event.timestamp;
      return;
    }
  }
  updateSoon();
}
let unsubscribe:(()=>void)|undefined;
function listen(){
  unsubscribe?.();
  unsubscribe=client.subscribe(onEvent,conn=>{
    const wasOffline=ctx.conn==="offline";
    ctx.conn=conn;
    bar.innerHTML=header(ctx);
    if(live&&conn==="online"&&(loaded||wasOffline))updateSoon();
  });
}
function setWorking(busy:boolean){
  working=busy;
  app.toggleAttribute("aria-busy",busy);
  if(input())input().readOnly=busy;
  if(sheet.open)sheet.querySelectorAll<HTMLButtonElement>("button:not([disabled]),button[data-lock]").forEach(b=>{
    b.disabled=busy;b.toggleAttribute("data-lock",busy);
  });
}
async function perform(fn:()=>Promise<void>){
  if(working)return;
  setWorking(true);
  try{await fn()}catch(e){error(e)}finally{setWorking(false)}
}
async function send(){
  if(working)return;
  const d=ctx.draft;
  const text=d.text.trim();
  if(!text){toast("请先写下要交代的事。");return focusDraft()}
  const related=ctx.db.tasks.filter(t=>t.sessionId===ctx.id&&t.status==="running");
  let target=d.target;
  if(!live&&!target&&d.intent==="auto"&&/^(补充|再加|别|不要|请勿|只查|只检查|改成|改为|先不|不用|记得|仅限)/.test(text)){
    if(related.length>1)return toast("有多项任务在运行，请点目标任务上的「补充要求」。");
    target=related[0]?.taskId;
  }
  if(target&&findTask(target)?.status!=="running")return toast("该任务已不能追加要求。");
  const forced=ctx.db.nodes.find(n=>n.nodeId===d.nodeId);
  if(d.nodeId&&(!forced||forced.status!=="online"||(d.engine&&!forced.engines.includes(d.engine))))return toast("所选设备或工具不可用，请重新选择。");
  const s=session(ctx.id);
  d.messageId??="m-"+crypto.randomUUID();
  d.receivedAt??=Date.now();
  const request:SendInput={messageId:d.messageId,receivedAt:d.receivedAt,senderId:who,
    sessionId:s?.sessionId,conversationKey:s?.conversationKey||"web-"+(s?.sessionId||d.messageId),text,
    attachments:d.files,taskId:target,intent:d.intent,preferredNodeId:d.nodeId||undefined,preferredEngine:d.engine};
  const original=draftId();
  ctx.sending=true;render();
  let nextId:string|undefined;
  await perform(async()=>{
    const ack=await client.send(request);
    nextId=ack.sessionId;drafts.delete(original);ctx.draft=fresh();
    await refresh();
    const chat=session(ack.sessionId);
    if(!chat){updateSoon();throw new Error("消息已受理，会话正在同步，请稍后刷新。")}
    if(live&&!chat.messages.some(m=>m.messageId===request.messageId||m.turnId===ack.turnId&&m.role==="user"))
      chat.messages.push({role:"user",text,timestamp:request.receivedAt,turnId:ack.turnId,attachments:request.attachments});
    if(live&&ack.reply&&!chat.messages.some(m=>m.turnId===ack.turnId&&m.role==="holt"||m.messageId===ack.reply?.replyId))
      chat.messages.push({role:"holt",text:ack.reply.summary,timestamp:ack.reply.createdAt,turnId:ack.turnId});
  });
  ctx.sending=false;
  if(nextId&&session(nextId)){
    if(ctx.page==="chat"&&ctx.id===nextId){render();main.scrollTop=main.scrollHeight}
    else navigate("chat",nextId,{replace:ctx.page==="chat"&&!ctx.id});
  }else render();
  focusDraft();
}
async function addFiles(files:File[]){
  if(!files.length||working)return;
  const d=ctx.draft;
  if(files.length+d.files.length>8)return toast("每条消息最多附加 8 个文件。");
  await perform(async()=>{
    for(const file of files){
      d.files.push(await client.upload(file));
      d.messageId=undefined;
      render();
    }
    toast(live?"文件已上传。":"演示只保留文件名，不读取文件内容。");
  });
}

async function mutate(id:string,work:()=>Promise<void>){
  await perform(async()=>{
    ++version;
    await work();await refresh();
    render();
    if(sheet.open) show("task",id);
    else if(ctx.page==="chat")main.scrollTop=main.scrollHeight;
  });
}
async function resolve(id:string,reject:boolean){
  const a=approval(id);
  if(!a||!openApproval(a)||findTask(a.taskId)?.status!=="waiting_approval"){
    el("branch-error").textContent="审批已失效，请刷新查看最新进度。";return;
  }
  const field=el<HTMLInputElement>("branch");
  const branch=field?.value.trim();
  const edit=!reject&&field&&branch!==a.branch;
  if(edit&&!validBranch(branch)){
    el("branch-error").textContent="请输入新的分支名，如 fix/login。不能推送到主分支。";field.focus();return;
  }
  await mutate(a.taskId,()=>client.decide({approvalId:id,decision:reject?"reject":edit?"edit_args":"approve",
    editedArgs:edit?{branch}:undefined,decidedBy:who,decidedAt:Date.now()}));
}
async function preview(uri:string){
  const prev=dialogType,from=dialogId,branch=el<HTMLInputElement>("branch")?.value;
  const t=ctx.db.tasks.find(t=>t.artifactRefs.some(ref=>ref===uri));
  if(!t)return noMatch();
  const wasOpen=sheet.open;
  await perform(async()=>{
    const file=await client.artifact(uri);artifact=file;
    undoArtifact=wasOpen&&["task","approveView"].includes(prev)?()=>{
      show(prev,from);
      const f=el<HTMLInputElement>("branch");
      if(f&&branch!=null){f.value=branch;f.dispatchEvent(new Event("input",{bubbles:true}))}
    }:undefined;
    panel({title:"成果预览",body:`<div class="stack"><h3>${esc(file.name)}</h3>
      <pre class="preview">${esc(file.text)}</pre><div class="mono muted">${esc(uri)}</div>
      ${live?"":'<p class="small muted">本地示例成果</p>'}</div>`,
      actions:(undoArtifact?btn("fromPreview","返回","ghost","back"):btn("task","所属任务","ghost","",t.taskId))+
        '<span class="spacer"></span>'+btn("copyFile","复制","plain","copy")+btn("download","下载文本","primary","download")},"artifact",uri,true);
  });
}
async function copyText(text:string){
  try{
    await navigator.clipboard.writeText(text);
    if(sheet.open)el("sheet-error").textContent="已复制。";else toast("已复制。");
  }catch{
    panel({title:"选中文本后复制",body:`<textarea id="copyArea" rows="9" readonly class="field">${esc(text)}</textarea>`,actions:btn("close","完成")});
    el<HTMLTextAreaElement>("copyArea").select();
  }
}
function download(){
  if(!artifact)return;
  const a=document.createElement("a");
  a.href=URL.createObjectURL(new Blob([artifact.text],{type:"text/plain;charset=utf-8"}));
  const name=artifact.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g,"_");
  a.download=/\.(txt|md)$/i.test(name)?name:name+".txt";
  a.click();setTimeout(()=>URL.revokeObjectURL(a.href),10000);
}
function reset(){
  store(STORAGE,"",true);store(STORAGE,"");store(prefsKey,"");
  history.replaceState(null,"","#/home");location.reload();
}
function applyPrefs(){
  const intent=sheet.querySelector<HTMLInputElement>("input[name=intent]:checked")!.value as Intent;
  const nodeId=intent==="chat"?"":el<HTMLSelectElement>("host").value;
  const engine=nodeId?el<HTMLSelectElement>("engine").value||undefined:undefined;
  Object.assign(ctx.draft,{intent:nodeId?"task":intent,nodeId,engine,messageId:undefined});
  sheet.close();render();focusDraft();
}
async function click(act:string,id:string){
  if(working)return;
  const t=findTask(id),d=ctx.draft;
  switch(act){
    case "menu":
      if(matchMedia("(max-width:980px)").matches)menu(!app.classList.contains("open"));
      else app.classList.toggle("compact");
      break;
    case "dismiss":el("problem").hidden=true;break;
    case "reload":{
      const initial=!loaded;
      await perform(async()=>{
        bar.querySelector(".reload svg")?.classList.add("spin");
        try{
          await refresh();listen();
          loaded=true;
          if(!initial)render();
          toast("工作区已刷新。");
        }finally{bar.innerHTML=header(ctx)}
      });
      if(initial&&loaded)route();
      break;
    }
    case "close":sheet.close();break;
    case "home":case "tasks":case "approvals":case "devices":case "files":navigate(act);break;
    case "filter":ctx.filter=id;render();break;
    case "session":navigate("chat",id);break;
    case "new":case "newTask":case "assign":{
      const draft=fresh();
      if(act!=="new")draft.intent="task";
      if(act==="assign")draft.nodeId=id;
      navigate("chat","",{draft,focus:true});break;
    }
    case "docs":case "log":helpTab=act==="log"?"log":"guide";navigate("docs");break;
    case "back":if(history.state?.holt&&history.length>1)history.back();else navigate("home");break;
    case "clearLog":records.length=0;render();break;
    case "docTab":helpTab=id;render();break;
    case "rename":rename(id);break;
    case "saveName":{
      const name=el<HTMLInputElement>("name").value.trim();
      if(!name)return error(new Error("请输入会话名称。"));
      ctx.names.set(id,name);saveNames();sheet.close();render();break;
    }
    case "pin":ctx.pins=ctx.pins.includes(id)?ctx.pins.filter(item=>item!==id):[id,...ctx.pins];saveNames();sheet.close();render();break;
    case "settings":showSettings();break;
    case "changeMode":changeMode();break;
    case "theme":case "setTheme":
      theme(id||(ctx.theme==="system"?"light":ctx.theme==="light"?"dark":"system"));
      if(sheet.open)showSettings();else toast(({light:"浅色模式",dark:"深色模式",system:"跟随系统"})[ctx.theme]);break;
    case "resetCheck":panel({title:"重置本地演示？",body:"当前浏览器中保存的演示对话、任务、审批和会话偏好将被清除。",
      actions:btn("settings","返回")+btn("reset","确认重置","danger")});break;
    case "reset":if(!live)reset();break;
    case "search":showSearch(id);break;
    case "task":case "approveView":case "device":show(act,id);break;
    case "steer":
      if(!t||t.status!=="running")return noMatch();
      navigate("chat",t.sessionId,{draft:{...fresh(),target:id},focus:true});break;
    case "retry":
      if(!t)return noMatch();
      navigate("chat","",{draft:{...fresh(),intent:"task",text:t.goal,nodeId:t.nodeId,engine:t.engine},focus:true});break;
    case "untarget":d.target=undefined;d.messageId=undefined;render();focusDraft();break;
    case "advance":if(client.advance)await mutate(id,()=>client.advance!(id));break;
    case "fromPreview":undoArtifact?.();break;
    case "confirm":case "reject":await resolve(id,act==="reject");break;
    case "cancelCheck":
      if(!t)return noMatch();
      panel({title:"取消这项任务？",body:`<p>将停止「${esc(taskTitle(t))}」的后续操作。已经执行的步骤不会自动撤回。</p>`,
        actions:btn("task","返回","plain","",id)+btn("cancel","确认取消","danger","",id)});break;
    case "cancel":await mutate(id,()=>client.cancel(id));break;
    case "artifact":await preview(id);break;
    case "copyFile":if(artifact)await copyText(artifact.text);break;
    case "copy":await copyText(session(ctx.id)?.messages[Number(id)]?.text||"");break;
    case "download":download();break;
    case "quick":d.text=shortcuts[Number(id)]![2];d.messageId=undefined;render();focusDraft();break;
    case "attach":el<HTMLInputElement>("upload").click();break;
    case "remove":d.files.splice(Number(id),1);d.messageId=undefined;render();focusDraft();break;
    case "send":await send();break;
    case "prefs":case "pickDevice":panel(prefs(ctx,act==="pickDevice"),"prefs");refreshPrefs(ctx);break;
    case "applyPrefs":applyPrefs();break;
  }
}
app.addEventListener("click",e=>{
  if(!(e.target instanceof Element))return;
  if(e.target===sheet){
    const r=sheet.getBoundingClientRect();
    if(!working&&(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom))sheet.close();
    return;
  }
  const b=e.target.closest<HTMLButtonElement>("[data-act]");
  if(b&&!b.disabled)void click(b.dataset.act!,b.dataset.id||"").catch(error);
});
sheet.addEventListener("cancel",e=>{if(working)e.preventDefault()});
app.addEventListener("input",e=>{
  const field=e.target as HTMLInputElement;
  if(field.id==="compose"){ctx.draft.text=field.value;ctx.draft.messageId=undefined;ctx.draft.receivedAt=undefined;expand()}
  if(field.id==="lookup")matchSearch();
  if(field.id==="query"){
    ctx.query=field.value;
    el("results").innerHTML=ctx.page==="files"?fileRows(ctx.db,ctx.query):rows(ctx);
  }
  if(field.id==="branch"){
    el("branch-error").textContent="";
    const ok=sheet.querySelector("[data-act=confirm]");
    if(ok)ok.innerHTML=icon("check","sm")+(approval(dialogId)?.branch===field.value.trim()?"批准本次":"修改后批准");
  }
});
app.addEventListener("change",e=>{
  const field=e.target as HTMLInputElement;
  if(field.id==="remember"){
    remember=field.checked;store("holt:remember",remember?"yes":"");store(STORAGE,"",remember);save();
  }
  if(field.id==="upload"){
    const files=Array.from(field.files||[]);field.value="";void addFiles(files);
  }
  if(field.id==="host"||field.name==="intent"){
    if(field.id==="host"&&field.value)sheet.querySelector<HTMLInputElement>("input[value=task]")!.checked=true;
    if(field.name==="intent"&&field.value==="auto")el<HTMLSelectElement>("host").value="";
    refreshPrefs(ctx);
  }
});
document.addEventListener("keydown",e=>{
  if(e.isComposing||e.keyCode===229||working)return;
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==="k"&&!sheet.open){e.preventDefault();showSearch();return}
  if(sheet.open){
    if(dialogType==="search"&&["ArrowDown","ArrowUp","Enter"].includes(e.key)){
      const items=el("matches").querySelectorAll("button");
      if(!items.length)return;
      e.preventDefault();
      if(e.key==="Enter")items[selected]?.click();
      else{
        items[selected]?.classList.remove("selected");
        selected=(selected+(e.key==="ArrowDown"?1:-1)+items.length)%items.length;
        items[selected]!.classList.add("selected");
        items[selected]!.scrollIntoView({block:"nearest"});
      }
    }else if(e.key==="Enter"&&dialogType==="rename"&&e.target===el("name"))void click("saveName",dialogId);
    return;
  }
  if(e.key==="Escape")menu(false);
  if(e.target===input()&&e.key==="Enter"&&!e.shiftKey){e.preventDefault();void send().catch(error)}
});
app.addEventListener("dragover",e=>{
  if(input()&&e.dataTransfer?.types.includes("Files")){e.preventDefault();main.querySelector(".composer")?.classList.add("drag")}
});
app.addEventListener("dragleave",()=>main.querySelector(".composer")?.classList.remove("drag"));
app.addEventListener("drop",e=>{
  e.preventDefault();
  main.querySelector(".composer")?.classList.remove("drag");
  if(!sheet.open&&input())void addFiles([...e.dataTransfer?.files||[]]);
});
matchMedia("(max-width:980px)").addEventListener("change",()=>menu(false));
async function start(){
  try{
    await refresh();loaded=true;route();listen();
  }catch(e){
    render();error(e);
    main.innerHTML='<div class="loading">暂时无法读取工作区。可以重试，或切换到本地演示。</div>';
  }
}
void start();
