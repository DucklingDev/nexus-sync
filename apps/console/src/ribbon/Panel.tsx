import {useEffect,useState} from "react";
import {Editor} from "./Editor";
import {validLayout,type Catalog,type Library} from "./model";
import "./editor.css";
import {Glyph} from "./Glyph";

type Entry={version:number;value:unknown};
type Device=Catalog & {name?:string};
function isDevice(key:string, value:unknown):value is Device {
  const c=value as Device;
  return !!c && typeof c.device==="string" && key==="catalog-"+c.device &&
    ["mobile","desktop"].includes(c.platform) && (!c.name||typeof c.name==="string") &&
    [c.tools,c.commands].every(list=>Array.isArray(list)&&list.every(t=>t&&typeof t.id==="string"&&typeof t.title==="string"));
}

export function RibbonPanel({api,vault,vaults,select,revision}:{
  revision:number;
  api:(path:string,init?:RequestInit)=>Promise<unknown>;vault:string;
  vaults:{id:string;name:string}[];select:(id:string)=>void
}){
  const [entries,set]=useState<Record<string,Entry>>({});
  const [selected,pick]=useState("");
  const [status,msg]=useState("正在读取设备…");
  const [dirty,setDirty]=useState(false);
  const [busy,setBusy]=useState(false);
  const leave=()=>!busy&&(!dirty||confirm("放弃未保存的修改？"));
  const [tick,reload]=useState(0);
  const url="/api/v1/admin/ribbon/"+encodeURIComponent(vault);
  // Keep the last loaded layout while refreshing. Never replace a draft
  // or its base version while an edit or save is in progress.
  useEffect(()=>{
    if(dirty||busy)return;
    let live=true;
    let loading=false;
    async function refresh(){
      if(loading||document.hidden)return;
      loading=true;
      try{
        const data=await api(url) as Record<string,Entry>;
        if(live){set(data);msg("")}
      }catch(e){
        if(live)msg("加载失败 "+String(e));
      }finally{loading=false}
    }
    void refresh();
    const timer=window.setInterval(refresh,10000);
    document.addEventListener("visibilitychange",refresh);
    return ()=>{
      live=false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange",refresh);
    };
  },[url,api,tick,selected,dirty,busy,revision]);
  const devices:Device[]=[];
  const library:Library={};
  for(const [k,{value}] of Object.entries(entries)){
    if(isDevice(k,value))devices.push(value);
    else if(validLayout(value))library[k]=value;
  }
  devices.sort((a,b)=>a.platform.localeCompare(b.platform));
  const device=devices.find(d=>d.device===selected)??devices[0];
  return <section className="nxr">
    <div className="nxr-head">
      <div className="nxr-devices" aria-label="选择设备">
        {devices.map(d=><button key={d.device} disabled={busy} aria-pressed={d.device===device?.device}
          onClick={()=>{if(d!==device&&leave()){setDirty(false);pick(d.device)}}}>
          <Glyph name={d.platform==="mobile"?"phone":"monitor"} />
          {d.name||d.device}
        </button>)}
      </div>
      <div className="nxr-controls">
        <select aria-label="仓库" value={vault} disabled={busy} onChange={e=>{if(leave())select(e.target.value)}}>
          {vaults.map(v=><option key={v.id} value={v.id}>{v.name}</option>)}
        </select>
        <button aria-label="刷新设备" title="刷新设备" disabled={busy} onClick={()=>{if(leave()){setDirty(false);reload(tick+1)}}}><Glyph name="refresh" size={16}/></button>
      </div>
    </div>
    {device&&status&&<p role="alert">{status}</p>}
    {device?<Editor key={vault+":"+device.device+":"+tick} catalog={device} library={library} dirty={setDirty} saving={setBusy} save={async(value)=>{
      const key="device-"+device.device;
      const updated=await api(url,{method:"PUT",body:JSON.stringify({key,value,version:entries[key]?.version??0})}) as Entry;
      set(prev=>({...prev,[key]:updated}));
    }}/>:<p className="nxr-card nxr-empty">{status||"暂无设备。请在该仓库启用 Nexus Ribbon 并连接 Nexus Sync，完成一次同步后刷新。"}</p>}
  </section>
}
