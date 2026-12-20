import type {
  ArtifactUri,
  ControlPlaneEvent,
  CreateSessionRequest,
  OutboundReply,
  SendMessageRequest,
  SendMessageResponse,
  TaskStatus,
  WorkerEngine,
} from "@holt/contracts";
import type { Approval, Client, Kind, Log, SendInput, Session, Task, Workspace } from "./model.js";
import { isWorkspace } from "./http.js";

const engineNames: Record<WorkerEngine, string> = { codex: "Codex", pi: "Pi", agy: "Antigravity" };
const statusNames: Record<TaskStatus, string> = {
  queued: "排队中", running: "运行中", waiting_approval: "待审批",
  done: "已完成", failed: "失败", cancelled: "已取消",
};
const progress: Record<Kind, string> = {
  inspect: "正在检查磁盘空间与服务日志",
  report: "正在梳理资料并整理提纲",
  archive: "正在按主题整理文档",
  code: "正在检查工作区里的代码变更",
  generic: "已开始处理你的要求",
};

function saveResult(state: Workspace, task: Task, name: string, text: string) {
  const uri: ArtifactUri = "artifact://" + task.nodeId + "/" + task.taskId + "/" + name as ArtifactUri;
  task.artifactRefs = [uri];
  state.artifacts ??= {};
  state.artifacts[uri] = text;
}

function newApproval(task: Task, branch: string): Approval {
  const repo = "jayceholt/Holt";
  return {
    type: "approval.requested", approvalId: "ap-" + task.taskId.slice(2),
    taskId: task.taskId, sessionId: task.sessionId, nodeId: task.nodeId, repo, branch,
    riskLevel: "L2_EXTERNAL_WRITE", actionSummary: "推送代码到远端新分支",
    details: "将在 " + repo + " 新建分支 " + branch + "，协作者可见，不会合并到主分支。",
    timestamp: task.updatedAt,
  };
}

function initialWorkspace(): Workspace {
  const now = Date.now();
  const ago = (minutes: number) => now - minutes * 60_000;
  const workspace: Workspace = {
    sessions: [], tasks: [], approvals: [], artifacts: {},
    nodes: [
      { nodeId: "mac", label: "Mac mini", os: "macos", engines: ["codex", "pi"], tags: ["常开主机"], status: "online", lastHeartbeatAt: now - 8_000 },
      { nodeId: "cloud", label: "云服务器", os: "linux", engines: ["pi", "agy"], tags: ["远程主机"], status: "online", lastHeartbeatAt: now - 5_000 },
      { nodeId: "desk", label: "书房电脑", os: "windows", engines: ["codex", "agy"], tags: ["本地工作站"], status: "offline", lastHeartbeatAt: ago(69) },
    ],
  };
  function sample(id: number, kind: Kind, title: string, goal: string, nodeId: string,
    engine: WorkerEngine, status: TaskStatus, steps: [number, string][], channel: Session["channel"] = "web_client") {
    const timeline = steps.map(([minutes, text]) => ({ at: ago(minutes), text }));
    const { at: updatedAt, text: summary } = timeline.at(-1)!;
    const task: Task = {
      taskId: "t-" + id, sessionId: "s-" + id, kind, title, goal, nodeId, engine, status,
      constraints: [], workspaceRef: "workspace:demo", memoryHints: [], artifactRefs: [],
      createdAt: timeline[0]!.at, updatedAt, timeline, summary,
    };
    const label = workspace.nodes.find(n => n.nodeId === nodeId)!.label;
    workspace.tasks.push(task);
    workspace.sessions.push({
      sessionId: task.sessionId, title, channel, nodeId, engine, conversationKey: "web-" + task.sessionId,
      messages: [
        { role: "user", text: goal, timestamp: task.createdAt },
        { role: "holt", text: "已交给 " + label + " 上的 " + engineNames[engine] + " 处理，你可以接着聊别的事。",
          timestamp: task.createdAt + 600, taskId: task.taskId },
      ],
    });
    return task;
  }
  const login = sample(104, "code", "修复登录状态异常", "帮我排查登录后偶尔自动退出的问题。修好后跑一遍测试，再推到远端新分支。",
    "mac", "codex", "waiting_approval", [[18, "收到任务，已分配给 Mac mini"], [15, "定位到会话续期时的时间判断错误"],
      [8, "完成本地修复，12 项回归测试全部通过"], [2, "推送新分支前，等待你的批准"]]);
  saveResult(workspace, login, "登录修复说明.md",
    "登录状态异常 · 本地修复说明\n\n原因\n会话续期时混用了秒和毫秒，导致有效会话被提前判定为过期。\n\n本地修改\n统一用毫秒比较到期时间。覆盖临界时间和重复登录场景。\n\n验证\n12 项回归测试通过。");
  workspace.approvals.push(newApproval(login, "fix/session-expiry"));
  sample(103, "report", "整理本周开发周报", "把本周的提交和任务记录整理成一份开发周报。",
    "mac", "pi", "running", [[8, "收到飞书消息，已分配给 Mac mini"], [6, "已读取本周任务与提交记录"], [3, "正在汇总本周的改动和测试结果"]], "feishu");
  sample(102, "inspect", "巡检云服务器", "检查云服务器运行状态，重点看磁盘占用和近期错误。",
    "cloud", "pi", "running", [[6, "云服务器已接收巡检任务"], [4, "已完成磁盘空间检查"], [1, "正在检查服务日志"]]);
  const docs = sample(101, "archive", "归档项目文档", "帮我按主题整理项目资料，生成文档索引。",
    "mac", "codex", "done", [[81, "读取工作区目录"], [75, "按主题整理了 8 份文档"], [68, "已生成项目文档索引"]]);
  saveResult(workspace, docs, "文档索引.md",
    "Holt · 文档索引\n\n项目简介\n01 产品目标　02 快速开始\n\n运行机制\n03 会话路由　04 执行节点　05 任务状态\n\n本地开发\n06 数据初始化　07 接口约定　08 测试指南");
  workspace.sessions.push({
    sessionId: "s-100", conversationKey: "web-s-100", title: "多设备如何协作", channel: "web_client", nodeId: "mac", engine: "pi",
    messages: [
      { role: "user", text: "如果电脑关机，其他设备的工作会停吗？", timestamp: ago(165) },
      { role: "holt", text: "别的在线设备会继续自己的任务。关机设备上的任务要等它恢复，跨设备接手还要确认工作目录和权限。", timestamp: ago(165) + 2_000 },
    ],
  });
  sample(99, "code", "运行回归测试", "在 Mac mini 上运行登录模块的回归测试。",
    "mac", "codex", "failed", [[201, "已分配给 Mac mini"], [199, "测试环境启动超时，请重试"]]);
  return workspace;
}

// Offline dispatch is intentionally deterministic. An explicit choice in the composer wins.
function classify(text: string) {
  if (/巡检|磁盘|服务器|主机|服务状态|服务日志/.test(text)) return "inspect";
  if (/归档|文档索引/.test(text)) return "archive";
  if (/周报|纪要|总结|整理|摘要/.test(text)) return "report";
  if (/代码|分支|提交|修复|登录|测试|仓库|推送|推到|bug|git|\bpr\b/i.test(text)) return "code";
  if (/报告|汇报|文档/.test(text)) return "report";
  return "generic";
}

function isRequest(text: string): boolean {
  if (/^(请问|为什么|何时|现在有|目前有|哪些|怎么|什么)|进度(如何|怎么样|呢|到哪)|[吗呢?？]$/.test(text)) return false;
  return /帮我|请|写一|写个|做一|整理|检查|巡检|修复|运行|跑一下|分析|生成|汇总|测试|排查|审查|推送|执行|翻译|创建|设计|开发|调整|优化|修一下|调研|给我|修好|查一下|查下|归档/.test(text);
}

function needsPush(instruction: string, previous = false): boolean {
  if (/(别|不|禁止|无需|请勿).{0,8}(推送|推到|提交|上传|远端|push)|仅本地|只读|只(做|查|检查|看)|不改|别改/i.test(instruction)) return false;
  return previous || /推送|推到|发布到|git push|push\b/i.test(instruction);
}

function shortTitle(text: string): string {
  if (/巡检|检查云服务器/.test(text)) return "检查云服务器运行状态";
  if (/开发周报/.test(text)) return "生成本周开发周报";
  if (/审查 Holt/.test(text)) return "审查 Holt 近期改动";
  const line = Array.from(text.split(/[。\n]/)[0] || text);
  return line.length > 28 ? line.slice(0, 28).join("") + "…" : line.join("");
}

export function createDemoClient(log:Log, seed?:Workspace):Client{
  const db=seed&&isWorkspace(seed)?structuredClone(seed):initialWorkspace();
  const issued=new Map<string,SendMessageResponse>();
  let listen=(event:ControlPlaneEvent)=>{ void event };
  const id=(prefix:string)=>prefix+"-"+crypto.randomUUID().slice(0,12);
  function emit(event:ControlPlaneEvent){
    log("SSE",event.type,null,structuredClone(event));
    listen(event);
  }
  function findTask(key:string){
    const t=db.tasks.find(item=>item.taskId===key);
    if(!t)throw new Error("任务已不存在。");
    return t;
  }
  function mark(task:Task,status:TaskStatus,summary:string){
    const timestamp=Date.now();
    Object.assign(task,{status,summary,updatedAt:timestamp});
    (task.timeline??=[]).push({at:timestamp,text:summary});
    const {taskId,sessionId,nodeId,engine,artifactRefs}=task;
    emit({type:"task.updated",taskId,sessionId,nodeId,engine,status,summary,artifactRefs,timestamp});
  }
  function report(task:Task){
    const s=db.sessions.find(row=>row.sessionId===task.sessionId);
    s?.messages.push({role:"holt",text:"「"+task.title+"」"+task.summary,timestamp:Date.now()});
  }
  function answer(text:string, sessionId:string){
    if(/设备|在线|机器/.test(text))return "当前在线的设备有 "+db.nodes.filter(n=>n.status==="online").map(n=>n.label).join("、")+"。";
    if(/进度|任务|在做|怎么样|情况|状态|忙什么|完成/.test(text)){
      const focused=db.tasks.filter(t=>t.sessionId===sessionId);
      const items=focused.length&&!/所有|全部|哪些任务/.test(text)?focused:db.tasks;
      return items.slice(0,8).map(t=>t.title+" · "+statusNames[t.status]+"\n"+t.summary).join("\n\n");
    }
    if(/你好|早上好|hello|^hi/i.test(text))return "你好，Jayce。你可以问我「现在有哪些任务？」或「哪些设备在线？」。";
    return "消息已留在当前会话。离线演示支持查询进度和设备，试试「帮我整理周报」可以体验后台派活。";
  }
  function dispatch(input:SendInput): SendMessageResponse {
    const {text,senderId,attachments,conversationKey,messageId,receivedAt}=input;
    const s=input.sessionId?db.sessions.find(item=>item.sessionId===input.sessionId):undefined;
    if(input.sessionId&&!s)throw new Error("会话已不存在。");
    const target=input.taskId?findTask(input.taskId):undefined;
    if(target&&(target.sessionId!==s?.sessionId||target.status!=="running"))throw new Error("该任务暂时无法接收补充。");
    const kind=classify(text);
    const job=!target&&(input.intent==="task"||(input.intent==="auto"&&isRequest(text)));
    const requested=target?.nodeId??input.preferredNodeId;
    const preferred=target?.engine??input.preferredEngine;
    const online=db.nodes.filter(n=>n.status==="online"&&n.engines.length&&(!preferred||n.engines.includes(preferred)));
    const node=requested?online.find(n=>n.nodeId===requested):
      online.find(n=>n.nodeId===(kind==="inspect"?"cloud":"mac"))??online[0];
    if(!node)throw new Error("找不到可用的设备或工具。");
    const engine:WorkerEngine=preferred??(kind==="code"&&node.engines.includes("codex")?"codex":node.engines.includes("pi")?"pi":node.engines[0]!);
    const nodeId=node.nodeId;
    const channel="web_client";
    const sessionId=s?.sessionId??id("s"),stamp=Date.now(), turnId=id("turn");
    const current:Session=s??{sessionId,title:shortTitle(text),channel,conversationKey,nodeId,engine,messages:[]};
    if(!s){
      const req:CreateSessionRequest={channel,senderId,conversationKey,title:current.title,
        preferredNodeId:input.preferredNodeId,preferredEngine:input.preferredEngine};
      log("POST","/v1/sessions",req,{sessionId,nodeId,engine,createdAt:stamp});
    }
    db.sessions=[current,...db.sessions.filter(x=>x!==s)];
    const body:SendMessageRequest={messageId,channel,senderId,conversationKey,text,attachments,receivedAt,
      anchor:{clientSessionId:sessionId,explicitEngine:input.preferredEngine,...(target?{explicitTaskId:target.taskId,explicitCommand:"steer"}:{})}};
    current.messages.push({role:"user",text,timestamp:stamp,attachments,messageId,turnId,taskId:target?.taskId});
    let taskId:string|undefined,summary:string;
    if(target){
      target.demo??={};
      target.demo.push=needsPush(text,target.demo.push);
      (target.demo.notes??=[]).push(text);
      mark(target,"running","补充要求 · "+text);
      summary="已把要求加到「"+target.title+"」。其他任务不受影响。";
    }else if(job){
      taskId=id("t");
      const t:Task={taskId,sessionId,nodeId,engine,goal:text,title:shortTitle(text),kind,
        createdAt:stamp,updatedAt:stamp,status:"queued",workspaceRef:"workspace:demo",memoryHints:[],constraints:[],artifactRefs:[],
        demo:{push:needsPush(text),fail:text.includes("模拟失败")}};
      db.tasks.unshift(t);
      mark(t,"queued","调度员已接收任务");
      mark(t,"running",progress[kind]);
      summary="已交给 "+node.label+" 上的 "+engineNames[engine]+"。"+(t.demo!.push?"推送前会先请你确认。":"你可以继续聊其他事情。");
    }else summary=answer(text,sessionId);
    const reply:OutboundReply={channel,replyId:id("r"),conversationKey,sessionId,summary,createdAt:stamp,artifactRefs:[],mode:"instant_reply",notifyLevel:"silent"};
    current.messages.push({role:"holt",text:summary,timestamp:stamp,turnId,taskId});
    const result:SendMessageResponse={accepted:true,sessionId,turnId,reply,
      routeDecision:{mode:"fast_table",action:target?"steer_worker":"resume_session",sessionId,targetNodeId:nodeId,
      engine,activeTaskId:target?.taskId,reason:target?"按任务编号追加要求":"按会话编号继续对话"}};
    const params=new URLSearchParams();
    if(!target&&input.intent!=="auto")params.set("intent",input.intent);
    if(!target&&input.preferredNodeId)params.set("preferredNodeId",input.preferredNodeId);
    log("POST","/v1/messages"+(params.size?"?"+params:""),body,result);
    emit({type:"session.settled",sessionId,turnId,reply,timestamp:Date.now()});
    return result;
  }
  return {
    async read(){return structuredClone(db)},
    async send(input){
      if(issued.has(input.messageId))return issued.get(input.messageId)!;
      const result=dispatch(input);
      issued.set(input.messageId,result);
      return result;
    },
    async upload(file){
      return {kind:"file",name:file.name,uri:"demo://"+id("file")};
    },
    async advance(taskId){
      const t=findTask(taskId);
      if(t.status!=="running")throw new Error("任务未在运行。");
      if(t.demo?.fail){mark(t,"failed","模拟执行超时，可以修改要求后重试。");report(t);return}
      const results:Record<Kind,[string,string]>={
        code:["代码检查.md","代码检查\n\n检查了会话过期和续期逻辑。建议统一时间单位，增加过期边界与重试场景的测试。"],
        report:["开发周报.md","本周开发周报\n\n已完成\n路由表、任务账本和消息存储已接入本地数据库。\n\n风险\n跨设备任务还需要验证断线恢复。\n\n下周计划\n验证会话恢复与审批回传。"],
        inspect:["巡检报告.md","云服务器巡检\n\n磁盘已使用 42%，剩余 58 GB。\n三个服务运行正常，近一小时没有持续报错。\n建议在磁盘占用超过 80% 时提醒。"],
        archive:["归档索引.md","文档整理结果\n\n项目概览、开发指南、接口说明、运行手册。"],
        generic:["任务回执.md","离线处理示例\n\n接入真实执行端后，这里会显示处理结果。"]
      };
      const [name,body]=results[t.kind??"generic"];
      saveResult(db,t,name,body+(t.demo?.notes?.length?"\n\n附加要求\n"+t.demo.notes.join("\n"):""));
      if(t.demo?.push){
        mark(t,"waiting_approval","本地步骤完成，等待批准推送分支");
        const a=newApproval(t,"review/"+t.taskId);
        db.approvals.unshift(a);
        emit(a);
      }else mark(t,"done","已生成"+name);
      report(t);
    },
    async decide(input){
      const a=db.approvals.find(row=>row.approvalId===input.approvalId);
      if(!a||a.decision||a.withdrawn||(a.expiresAt!==undefined&&a.expiresAt<=Date.now()))throw new Error("审批已处理或过期。");
      const t=findTask(a.taskId);
      if(t.status!=="waiting_approval")throw new Error("任务状态已变化。");
      if(input.decision==="edit_args"){
        const branch=input.editedArgs?.branch;
        if(typeof branch!=="string"||!validBranch(branch))throw new Error("请输入有效的新分支名。");
        a.branch=branch;
      }
      a.decision=input.decision;
      a.decidedAt=input.decidedAt;
      log("POST","/v1/approvals/"+a.approvalId+"/decision",input,{accepted:true});
      emit({type:"approval.resolved",taskId:t.taskId,sessionId:t.sessionId,approvalId:a.approvalId,
        decision:input.decision,decidedBy:input.decidedBy,timestamp:Date.now()});
      const skip=input.decision==="reject";
      mark(t,"running",skip?"已拒绝推送，保留本地成果":"已批准推送到 "+a.branch);
      mark(t,"done",skip?"已跳过推送，成果仅保留在本地":"模拟推送完成 · "+a.repo+" / "+a.branch);
      report(t);
    },
    async cancel(taskId){
      const t=findTask(taskId);
      if(!["running","queued","waiting_approval"].includes(t.status))throw new Error("任务已结束。");
      db.approvals.filter(a=>a.taskId===taskId&&!a.decision).forEach(a=>a.withdrawn=true);
      log("POST","/v1/tasks/"+taskId+"/cancel",{taskId},{accepted:true});
      mark(t,"cancelled","已取消，后续步骤已停止");report(t);
    },
    async artifact(uri){
      if(!db.artifacts||!Object.hasOwn(db.artifacts,uri))throw new Error("没有找到该成果。");
      const result={name:uri.split("/").pop()!,text:db.artifacts[uri]!};
      log("GET","/v1/artifacts",{uri},result);
      return result;
    },
    subscribe(onEvent,onStatus){listen=onEvent;onStatus("online");return ()=>{listen=()=>{}}}
  };
}

export function validBranch(text:string){
  return /^[a-zA-Z0-9][a-zA-Z0-9_/-]{0,70}$/.test(text)&&!/(\/$|\/\/|^(main|master)$)/i.test(text);
}
