import {useEffect,useRef,useState} from "react";

export type ModuleInfo={splitNavigation?:boolean;pluginId:string;title:string;icon:string;version:string;digest:string};
type Context={section?:"panel"|"settings";vault:string;theme:string;devices:{id:string;name:string;platform:string;online:boolean}[]};
type Api=(url:string,opts?:RequestInit)=>Promise<unknown>;

// This function is serialized into an opaque-origin iframe. Keep it self-contained.
function bootstrap(){
  const channel=new MessageChannel();
  const port=channel.port1;
  const listeners=new Set<()=>void>();
  const waiting=new Map<number,{resolve:(value:unknown)=>void;reject:(error:Error)=>void}>();
  let seq=0;
  port.onmessage=({data})=>{
    if(data.type==="change"){listeners.forEach(cb=>cb());return}
    const action=waiting.get(data.id);
    waiting.delete(data.id);
    if(data.error)action?.reject(new Error(data.error));
    else action?.resolve(data.value);
  };
  function call(method:string,input?:unknown){
    return new Promise((resolve,reject)=>{
      waiting.set(++seq,{resolve,reject});
      port.postMessage({id:seq,method,input});
    });
  }
  Object.assign(window,{NexusConsole:Object.freeze({
    context:()=>call("context"),
    list:()=>call("list"),
    set:(key:string,value:unknown,version:number)=>call("set",{key,value,version}),
    listFiles:()=>call("listFiles"),
    readFileDataUrl:(path:string)=>call("readFileDataUrl",{path}),
    uploadFile:(path:string,data:ArrayBuffer)=>call("uploadFile",{path,data}),
    previewFile:(path:string)=>call("previewFile",{path}),
    deleteFile:(path:string)=>call("deleteFile",{path}),
    onChange:(fn:()=>void)=>{listeners.add(fn);return ()=>listeners.delete(fn)}
  })});
  parent.postMessage("nexus-console-ready","*",[channel.port2]);
}

export function frameDocument(html:string){
  const csp="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'";
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><script>(${bootstrap.toString()})();</script>`+html;
}

type PreviewState = {
  path: string;
  name: string;
  loading: boolean;
  error: string;
  blobUrl: string;
  mime: string;
  deleting: boolean;
};

function previewKind(path: string, mime: string): "image" | "video" | "audio" | "pdf" | "other" {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (mime.startsWith("image/") || /^(png|apng|jpe?g|gif|webp|avif|bmp|svg|ico)$/.test(ext)) return "image";
  if (mime.startsWith("video/") || /^(mp4|webm|mov|m4v|ogv)$/.test(ext)) return "video";
  if (mime.startsWith("audio/") || /^(mp3|m4a|wav|ogg|oga|opus|flac|aac)$/.test(ext)) return "audio";
  if (mime === "application/pdf" || ext === "pdf") return "pdf";
  return "other";
}

export function ModuleFrame({info,api,apiBase="",token="",context,revision}:{
  info:ModuleInfo;api:Api;apiBase?:string;token?:string;context:Context;revision:number
}){
  const frame=useRef<HTMLIFrameElement>(null);
  const channel=useRef<MessagePort|null>(null);
  const current=useRef(context);
  current.current=context;
  const [error,fail]=useState("");
  const [preview,setPreview]=useState<PreviewState|null>(null);
  const previewUrlRef=useRef("");

  const closePreview=()=>{
    if(previewUrlRef.current){
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current="";
    }
    setPreview(null);
  };

  useEffect(()=>{
    const onKey=(e:KeyboardEvent)=>{
      if(e.key==="Escape")closePreview();
    };
    if(preview)window.addEventListener("keydown",onKey);
    return ()=>window.removeEventListener("keydown",onKey);
  },[preview]);

  useEffect(()=>()=>{
    if(previewUrlRef.current){
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current="";
    }
  },[]);

  const openPreview=async(filePath:string)=>{
    const vault=current.current.vault;
    if(!vault||!filePath)return;
    if(previewUrlRef.current){
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current="";
    }
    const name=filePath.split("/").pop()||filePath;
    setPreview({path:filePath,name,loading:true,error:"",blobUrl:"",mime:"",deleting:false});
    try{
      const url=`${apiBase}/api/v1/vaults/${encodeURIComponent(vault)}/files/content?path=${encodeURIComponent(filePath)}`;
      const headers:Record<string,string>={};
      if(token)headers["Authorization"]=`Bearer ${token}`;
      const res=await fetch(url,{headers});
      if(!res.ok){
        const text=await res.text();
        throw new Error(text||`HTTP ${res.status}`);
      }
      const mime=res.headers.get("Content-Type")||"application/octet-stream";
      const blob=await res.blob();
      const blobUrl=URL.createObjectURL(blob);
      previewUrlRef.current=blobUrl;
      setPreview({path:filePath,name,loading:false,error:"",blobUrl,mime,deleting:false});
    }catch(e){
      setPreview({path:filePath,name,loading:false,error:String(e),blobUrl:"",mime:"",deleting:false});
    }
  };

  const deleteFromPreview=async()=>{
    if(!preview||preview.deleting)return;
    const vault=current.current.vault;
    if(!vault)return;
    if(!window.confirm(`确定要删除附件「${preview.name}」吗？\n删除后会同步移除所有设备上的该文件。`))return;
    setPreview(prev=>prev?{...prev,deleting:true}:null);
    try{
      await api(`/api/v1/vaults/${encodeURIComponent(vault)}/files?path=${encodeURIComponent(preview.path)}`,{method:"DELETE"});
      closePreview();
      channel.current?.postMessage({type:"change"});
    }catch(e){
      setPreview(prev=>prev?{...prev,deleting:false,error:"删除失败："+String(e)}:null);
    }
  };

  const path="/api/v1/admin/modules/"+encodeURIComponent(info.pluginId)+"/"+info.digest;
  const storage=path+"/storage/"+encodeURIComponent(context.vault);
  useEffect(()=>{
    let alive=true;
    fail("");
    function ready(event:MessageEvent){
      if(event.source!==frame.current?.contentWindow||event.origin!=="null"||
        event.data!=="nexus-console-ready"||!event.ports[0]||channel.current)return;
      const port=channel.current=event.ports[0];
      port.onmessage=async({data})=>{
        if(!alive||!Number.isSafeInteger(data?.id))return;
        try{
          let value:unknown;
          const vault=current.current.vault;
          if(data.method==="context")value=current.current;
          else if(data.method==="list")value=await api(storage);
          else if(data.method==="set")value=await api(storage,{method:"PUT",body:JSON.stringify(data.input)});
          else if(data.method==="listFiles"){
            if(!vault)throw Error("请先选择仓库");
            const res=await api(`/api/v1/vaults/${encodeURIComponent(vault)}/files`) as {files?:unknown[]};
            value=res?.files??[];
          }
          else if(data.method==="readFileDataUrl"){
            if(!vault)throw Error("请先选择仓库");
            const filePath=String((data.input as {path?:string})?.path??"");
            if(!filePath)throw Error("文件路径不能为空");
            const url=`${apiBase}/api/v1/vaults/${encodeURIComponent(vault)}/files/content?path=${encodeURIComponent(filePath)}`;
            const headers:Record<string,string>={};
            if(token)headers["Authorization"]=`Bearer ${token}`;
            const res=await fetch(url,{headers});
            if(!res.ok)throw Error(`HTTP ${res.status}`);
            const blob=await res.blob();
            value=await new Promise<string>((resolve,reject)=>{
              const reader=new FileReader();
              reader.onload=()=>resolve(String(reader.result??""));
              reader.onerror=()=>reject(new Error("读取图片失败"));
              reader.readAsDataURL(blob);
            });
          }
          else if(data.method==="uploadFile"){
            if(!vault)throw Error("请先选择仓库");
            const payload=data.input as {path?:string;data?:ArrayBuffer};
            const filePath=String(payload?.path??"");
            if(!filePath||!(payload?.data instanceof ArrayBuffer))throw Error("无效的上传参数");
            const url=`${apiBase}/api/v1/vaults/${encodeURIComponent(vault)}/files/upload?path=${encodeURIComponent(filePath)}`;
            const headers:Record<string,string>={"Content-Type":"application/octet-stream"};
            if(token)headers["Authorization"]=`Bearer ${token}`;
            const res=await fetch(url,{method:"POST",headers,body:payload.data});
            if(!res.ok){
              const text=await res.text();
              throw Error(text||`HTTP ${res.status}`);
            }
            value=await res.json();
          }
          else if(data.method==="previewFile"){
            const filePath=String((data.input as {path?:string})?.path??"");
            void openPreview(filePath);
            value={ok:true};
          }
          else if(data.method==="deleteFile"){
            if(!vault)throw Error("请先选择仓库");
            const filePath=String((data.input as {path?:string})?.path??"");
            if(!filePath)throw Error("文件路径不能为空");
            value=await api(`/api/v1/vaults/${encodeURIComponent(vault)}/files?path=${encodeURIComponent(filePath)}`,{method:"DELETE"});
          }
          else throw Error("不支持的操作");
          if(alive)port.postMessage({id:data.id,value});
        }catch(e){if(alive)port.postMessage({id:data.id,error:String(e)})}
      };
    }
    window.addEventListener("message",ready);
    api(path).then(data=>{
      if(alive&&frame.current)frame.current.srcdoc=frameDocument((data as {html:string}).html);
    }).catch(e=>{if(alive)fail(String(e))});
    return ()=>{alive=false;window.removeEventListener("message",ready);channel.current?.close();channel.current=null};
  },[api,apiBase,token,path,storage]);
  const devices=JSON.stringify(context.devices);
  useEffect(()=>{channel.current?.postMessage({type:"change"})},[revision,context.theme,devices,context.section]);

  const kind=preview?previewKind(preview.path,preview.mime):"other";
  const isDark=context.theme==="dark";

  return <>{error&&<p role="alert">{error}</p>}
    <iframe title={info.title} sandbox="allow-scripts" referrerPolicy="no-referrer" ref={frame}
      style={{width:"100%",height:"calc(100dvh - 160px)",minHeight:480,display:blockOr("block"),border:0}}/>
    {preview&&(
      <div
        role="dialog"
        aria-modal="true"
        aria-label={preview.name}
        onClick={(e)=>{if(e.target===e.currentTarget)closePreview()}}
        style={{
          position:"fixed",inset:0,zIndex:1000,background:"rgba(9,13,22,0.78)",backdropFilter:"blur(6px)",
          display:"flex",alignItems:"center",justifyContent:"center",padding:20
        }}
      >
        <div style={{
          width:"min(1040px, 96vw)",height:kind==="pdf"?"min(88vh, 860px)":"auto",maxHeight:"90vh",
          display:"flex",flexDirection:"column",borderRadius:16,overflow:"hidden",
          background:isDark?"#111827":"#ffffff",color:isDark?"#f1f5f9":"#0f172a",
          border:`1px solid ${isDark?"#242f40":"#e2e8f0"}`,boxShadow:"0 24px 64px rgba(0,0,0,0.4)"
        }}>
          <div style={{
            display:"flex",alignItems:"center",justifyContent:"space-between",gap:12,padding:"14px 18px",
            borderBottom:`1px solid ${isDark?"#242f40":"#e2e8f0"}`,flexWrap:"wrap"
          }}>
            <div style={{minWidth:0,flex:1}}>
              <div style={{fontWeight:650,fontSize:14.5,whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{preview.name}</div>
              <div style={{fontSize:12,color:isDark?"#94a3b8":"#64748b",fontFamily:"ui-monospace,SFMono-Regular,Menlo,monospace",whiteSpace:"nowrap",overflow:"hidden",textOverflow:"ellipsis"}}>{preview.path}</div>
            </div>
            <div style={{display:"flex",alignItems:"center",gap:8,flexWrap:"wrap"}}>
              {preview.blobUrl&&(
                <>
                  <a href={preview.blobUrl} target="_blank" rel="noopener noreferrer" style={{
                    display:"inline-flex",alignItems:"center",height:32,padding:"0 12px",borderRadius:8,fontSize:12.5,fontWeight:500,textDecoration:"none",
                    color:isDark?"#e2e8f0":"#334155",border:`1px solid ${isDark?"#334155":"#cbd5e1"}`,background:"transparent"
                  }}>新窗口打开</a>
                  <a href={preview.blobUrl} download={preview.name} style={{
                    display:"inline-flex",alignItems:"center",height:32,padding:"0 12px",borderRadius:8,fontSize:12.5,fontWeight:500,textDecoration:"none",
                    color:"#fff",background:"#4f46e5"
                  }}>下载</a>
                </>
              )}
              <button type="button" disabled={preview.deleting} onClick={()=>void deleteFromPreview()} style={{
                height:32,padding:"0 12px",borderRadius:8,fontSize:12.5,fontWeight:500,cursor:"pointer",
                color:"#ef4444",border:"1px solid rgba(239,68,68,0.35)",background:"rgba(239,68,68,0.08)"
              }}>{preview.deleting?"删除中…":"删除"}</button>
              <button type="button" onClick={closePreview} style={{
                height:32,padding:"0 12px",borderRadius:8,fontSize:12.5,fontWeight:500,cursor:"pointer",
                color:isDark?"#e2e8f0":"#334155",border:`1px solid ${isDark?"#334155":"#cbd5e1"}`,background:"transparent"
              }}>关闭</button>
            </div>
          </div>
          <div style={{
            flex:1,minHeight:220,overflow:"auto",display:"flex",alignItems:"center",justifyContent:"center",
            padding:kind==="pdf"?0:20,background:isDark?"#090d16":"#f8fafc"
          }}>
            {preview.loading&&<div style={{fontSize:13.5,color:isDark?"#94a3b8":"#64748b"}}>正在加载附件内容…</div>}
            {!preview.loading&&preview.error&&<div style={{fontSize:13.5,color:"#ef4444",padding:16}}>加载失败：{preview.error}</div>}
            {!preview.loading&&!preview.error&&preview.blobUrl&&kind==="image"&&(
              <img src={preview.blobUrl} alt={preview.name} style={{maxWidth:"100%",maxHeight:"74vh",objectFit:"contain",borderRadius:8}}/>
            )}
            {!preview.loading&&!preview.error&&preview.blobUrl&&kind==="video"&&(
              <video src={preview.blobUrl} controls playsInline style={{maxWidth:"100%",maxHeight:"74vh",borderRadius:8,background:"#000"}}/>
            )}
            {!preview.loading&&!preview.error&&preview.blobUrl&&kind==="audio"&&(
              <div style={{width:"min(460px, 100%)",padding:24,borderRadius:12,background:isDark?"#111827":"#fff",border:`1px solid ${isDark?"#242f40":"#e2e8f0"}`,textAlign:"center"}}>
                <div style={{fontWeight:600,marginBottom:14}}>{preview.name}</div>
                <audio src={preview.blobUrl} controls style={{width:"100%"}}/>
              </div>
            )}
            {!preview.loading&&!preview.error&&preview.blobUrl&&kind==="pdf"&&(
              <iframe title={preview.name} src={preview.blobUrl} style={{width:"100%",height:"100%",minHeight:"72vh",border:0}}/>
            )}
            {!preview.loading&&!preview.error&&preview.blobUrl&&kind==="other"&&(
              <div style={{textAlign:"center",padding:24}}>
                <div style={{fontSize:14,fontWeight:600,marginBottom:8}}>浏览器暂不支持直接预览此格式</div>
                <div style={{fontSize:12.5,color:isDark?"#94a3b8":"#64748b",marginBottom:16}}>{preview.path}</div>
                <a href={preview.blobUrl} download={preview.name} style={{
                  display:"inline-flex",alignItems:"center",height:36,padding:"0 18px",borderRadius:9,fontSize:13,fontWeight:600,textDecoration:"none",
                  color:"#fff",background:"#4f46e5"
                }}>下载到本地查看</a>
              </div>
            )}
          </div>
        </div>
      </div>
    )}
  </>;
}

function blockOr(v:"block"){return v}
