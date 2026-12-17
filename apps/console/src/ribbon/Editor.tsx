import {useRef,useState} from "react";
import {resolve,type Catalog,type Library,type Row,type Layout} from "./model";
import {Glyph,icons} from "./Glyph";

type Props={
  catalog:Catalog; library:Library;
  dirty:(v:boolean)=>void; saving:(v:boolean)=>void;
  save:(value:Layout)=>Promise<void>;
};

export function Editor({catalog:c,library,save,dirty,saving}:Props){
  const mobile=c.platform==="mobile";
  const [draft,set]=useState<Row[]|null>(null);
  const [status,msg]=useState("");
  const [busy,lock]=useState(false);
  const [expanded,expand]=useState("");
  const [query,search]=useState("");
  const [over,hover]=useState(-1);
  const dialog=useRef<HTMLDialogElement>(null);
  const {rows:current}=resolve(c,library);
  const rows=draft??current;
  const tool=(r:Row)=>r.command?c.commands.find(t=>t.id===r.command):c.tools.find(t=>t.id===r.id);
  const label=(r:Row)=>r.label||tool(r)?.title||r.id;
  const icon=(r:Row)=>r.icon||tool(r)?.icon||"zap";
  const change=(v:Row[]|null)=>{set(v);dirty(!!v);msg("")};
  const patch=(i:number,v:Partial<Row>)=>change(rows.map((r,n)=>n===i?{...r,...v}:r));
  const move=(i:number,j:number)=>{
    if(i<0||j<0||i>=rows.length||j>=rows.length||i===j)return;
    const copy=rows.slice();copy.splice(j,0,...copy.splice(i,1));change(copy);
  };
  async function commit(){
    lock(true);saving(true);
    try{await save({rows});change(null);msg("已保存，等待设备同步")}
    catch(e){msg(e instanceof Error?e.message:String(e))}
    finally{lock(false);saving(false)}
  }
  const visible=rows.filter(r=>!r.hidden&&tool(r));
  const preview=visible.filter((r,i)=>!r.group||visible.findIndex(t=>t.group===r.group)===i);
  const results=c.commands.filter(t=>t.title.toLowerCase().includes(query.trim().toLowerCase())&&!rows.some(r=>r.command===t.id));
  function reveal(id:string){
    expand(id);
    requestAnimationFrame(()=>document.getElementById("nxr-"+id)?.scrollIntoView({block:"nearest"}));
  }
  return <div className="nxr-grid">
    <section className="nxr-card">
      <header className="nxr-list-head">
        <h3>工具栏布局 <span>已显示 {visible.length} / {rows.length}</span></h3>
        <button disabled={busy} onClick={()=>{search("");dialog.current?.showModal()}}><Glyph name="plus" size={16}/>添加命令</button>
      </header>
      <fieldset disabled={busy} onDragEnd={()=>hover(-1)}>
        {rows.map((r,i)=><div id={"nxr-"+r.id} key={r.id} className={"nxr-item"+(r.divider?" divided":"")+(over===i?" drop":"")+(expanded===r.id?" editing":"")}
          onDragOver={e=>{e.preventDefault();hover(i)}} onDrop={e=>{e.preventDefault();hover(-1);move(rows.findIndex(x=>x.id===e.dataTransfer.getData("text/nexus-ribbon")),i)}}>
          <div className="nxr-row">
            <span className="nxr-grip" draggable title="拖动排序" onDragStart={e=>e.dataTransfer.setData("text/nexus-ribbon",r.id)}><Glyph name="grip"/></span>
            <button className="nxr-name" aria-expanded={expanded===r.id} onClick={()=>expand(expanded===r.id?"":r.id)}>
              <span className="nxr-icon" style={{color:r.color||undefined}}><Glyph name={icon(r)}/></span>
              <span>{label(r)}</span>
              {(!tool(r)||r.group||r.command)&&<small>{!tool(r)?"未安装":r.group||"快捷命令"}</small>}
            </button>
            <div className="nxr-move">
              <button title="上移" disabled={!i} onClick={()=>move(i,i-1)}><Glyph name="up" size={16}/></button>
              <button title="下移" disabled={i===rows.length-1} onClick={()=>move(i,i+1)}><Glyph name="down" size={16}/></button>
            </div>
            <button title="编辑外观" aria-label={"编辑 "+label(r)} onClick={()=>expand(expanded===r.id?"":r.id)}><Glyph name="edit" size={16}/></button>
            <button role="switch" aria-label={"显示 "+label(r)} aria-checked={!r.hidden} onClick={()=>patch(i,{hidden:!r.hidden})}/>
          </div>
          {expanded===r.id&&<div className="nxr-details">
            <label>显示名称<input placeholder={tool(r)?.title||"名称"} value={r.label??""} onChange={e=>patch(i,{label:e.target.value})}/></label>
            <label>分组<input placeholder="同名按钮合并为菜单" value={r.group??""} onChange={e=>patch(i,{group:e.target.value})}/></label>
            <label>图标名称<input placeholder={tool(r)?.icon||"Lucide"} value={r.icon??""} onChange={e=>patch(i,{icon:e.target.value})}/></label>
            <label>图标颜色<input type="color" value={r.color||"#64748b"} onChange={e=>patch(i,{color:e.target.value})}/></label>
            <div>{icons.map(name=><button key={name} title={name} aria-pressed={icon(r)===name} onClick={()=>patch(i,{icon:name})}><Glyph name={name} size={16}/></button>)}</div>
            <div><label><input type="checkbox" checked={!!r.divider} onChange={()=>patch(i,{divider:!r.divider})}/>上方分隔线</label>
              <button onClick={()=>patch(i,{label:"",icon:"",color:"",group:"",divider:false})}>还原外观</button>
              {r.command&&<button className="danger" onClick={()=>change(rows.filter(x=>x!==r))}>移除命令</button>}
            </div>
          </div>}
        </div>)}
      </fieldset>
    </section>
    <aside className="nxr-card">
      <header><h3>实时预览</h3><span><Glyph name={mobile?"phone":"monitor"} size={15}/>{c.name||c.device}</span></header>
      <div className="nxr-stage">
        <div className={mobile?"nxr-phone":"nxr-window"}>
          <div className="nxr-chrome"><i/><i/><i/></div>
          <div className="nxr-canvas">
            <div className="nxr-rail">
              {preview.map(r=><button key={r.id} title={r.group||label(r)} aria-label={r.group||label(r)} className={r.divider?"divided":""}
                style={{color:r.group?undefined:r.color||undefined}} onClick={()=>reveal(r.id)}>
                <Glyph name={r.group?"folder":icon(r)} size={16}/>{mobile&&(r.group||label(r))}
              </button>)}
              {!preview.length&&<Glyph name="eye"/>}
            </div>
            {!mobile&&<div className="nxr-note" aria-hidden="true"><b/><i/><i/><i/><em/><i/><i/></div>}
          </div>
        </div>
      </div>
      <div className="nxr-actions">
        <button className="nxr-primary" disabled={busy||!draft} onClick={()=>void commit()}><Glyph name="sync"/>{busy?"保存中…":"保存并同步"}</button>
        {draft&&<button disabled={busy} onClick={()=>change(null)}>撤销修改</button>}
        {status&&<p role="status">{status}</p>}
      </div>
    </aside>
    <dialog ref={dialog} aria-label="添加快捷命令">
      <header><h3>添加快捷命令</h3><button aria-label="关闭" onClick={()=>dialog.current?.close()}><Glyph name="close"/></button></header>
      <label><Glyph name="search"/><input autoFocus placeholder={"搜索 "+c.commands.length+" 条命令"} value={query} onChange={e=>search(e.target.value)}/></label>
      <div>{results.map(t=><button key={t.id} onClick={()=>{change([...rows,{id:"shortcut:"+t.id,command:t.id,hidden:false}]);dialog.current?.close();reveal("shortcut:"+t.id)}}>
        {t.title}<Glyph name="plus" size={16}/></button>)}
        {!results.length&&<p>没有可添加的匹配命令</p>}</div>
    </dialog>
  </div>
}
