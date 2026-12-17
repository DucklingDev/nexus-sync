import {useEffect,useState} from "react";

// fetch supports the existing bearer header, without putting credentials in URLs.
export function useLive(base:string,token:string) {
  const [live,setLive]=useState(false);
  const [revision,setRevision]=useState(0);
  useEffect(()=>{
    setLive(false);
    if(!token)return;
    let stopped=false,connected=false,scheduled=0,retry=0,delay=1000;
    let controller:AbortController|undefined;
    const update=()=>{
      if(scheduled||stopped||document.hidden)return;
      scheduled=window.setTimeout(()=>{scheduled=0;setRevision(n=>n+1)},250);
    };
    async function connect(){
      controller=new AbortController();
      let timeout=0;
      const watch=()=>{
        clearTimeout(timeout);
        timeout=window.setTimeout(()=>controller?.abort(),40000);
      };
      try{
        watch();
        const res=await fetch(base+"/api/v1/admin/events",{
          signal:controller.signal,headers:{Authorization:"Bearer "+token}
        });
        if(!res.ok||!res.body||!res.headers.get("content-type")?.includes("text/event-stream"))return;
        const reader=res.body.pipeThrough(new TextDecoderStream()).getReader();
        let pending="";
        while(!stopped){
          const {done,value}=await reader.read();
          if(done||stopped)break;
          watch();
          pending+=value;
          const lines=pending.split("\n");
          pending=lines.pop()??"";
          for(const line of lines)if(line.startsWith("data:")){
            if(!connected){connected=true;setLive(true);delay=1000}
            update();
          }
        }
      }catch{/* Network interruption or proxy timeout. */}
      finally{
        clearTimeout(timeout);
        if(!stopped){
          connected=false;setLive(false);
          retry=window.setTimeout(connect,delay);
          delay=Math.min(15000,delay*2);
        }
      }
    }
    void connect();
    const timer=window.setInterval(()=>{if(!connected)update()},10000);
    document.addEventListener("visibilitychange",update);
    return ()=>{
      stopped=true;controller?.abort();clearTimeout(scheduled);clearTimeout(retry);
      clearInterval(timer);document.removeEventListener("visibilitychange",update);
    };
  },[base,token]);
  return {live,revision};
}
