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
    onChange:(fn:()=>void)=>{listeners.add(fn);return ()=>listeners.delete(fn)}
  })});
  parent.postMessage("nexus-console-ready","*",[channel.port2]);
}

export function frameDocument(html:string){
  const csp="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none'; connect-src 'none'";
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><meta name="referrer" content="no-referrer"><script>(${bootstrap.toString()})();</script>`+html;
}

export function ModuleFrame({info,api,context,revision}:{
  info:ModuleInfo;api:Api;context:Context;revision:number
}){
  const frame=useRef<HTMLIFrameElement>(null);
  const channel=useRef<MessagePort|null>(null);
  const current=useRef(context);
  current.current=context;
  const [error,fail]=useState("");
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
          if(data.method==="context")value=current.current;
          else if(data.method==="list")value=await api(storage);
          else if(data.method==="set")value=await api(storage,{method:"PUT",body:JSON.stringify(data.input)});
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
  },[api,path,storage]);
  const devices=JSON.stringify(context.devices);
  useEffect(()=>{channel.current?.postMessage({type:"change"})},[revision,context.theme,devices,context.section]);
  return <>{error&&<p role="alert">{error}</p>}
    <iframe title={info.title} sandbox="allow-scripts" referrerPolicy="no-referrer" ref={frame}
      style={{width:"100%",height:"calc(100dvh - 160px)",minHeight:480,display:"block",border:0}}/>
  </>;
}
