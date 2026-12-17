export type Tool = {id:string; title:string; icon:string; hidden?:boolean};
export type Catalog = {name?:string;device:string; platform:"mobile"|"desktop"; tools:Tool[]; commands:Tool[]};
export type Row = {id:string; hidden:boolean; label?:string; icon?:string; color?:string; command?:string; group?:string; divider?:boolean};
export type Layout = {rows:Row[]};
export type Library = Record<string, Layout | undefined>;
export const scopes = (c:Catalog) => ["global", c.platform, "device-"+c.device];
export function validLayout(value:unknown): value is Layout {
  const rows = (value as Layout | null)?.rows;
  return Array.isArray(rows) && rows.length <= 1000 && rows.every(r =>
    r && typeof r.id==="string" && r.id && typeof r.hidden==="boolean" &&
    [r.label,r.icon,r.command,r.group,r.color].every(v=>v===undefined || typeof v==="string") &&
    (r.divider===undefined||typeof r.divider==="boolean") &&
    (!r.color || /^#[0-9a-f]{6}$/i.test(r.color)) &&
    (r.command ? r.id==="shortcut:"+r.command : !r.id.startsWith("shortcut:"))
  ) && new Set(rows.map(r=>r.id)).size===rows.length;
}
export function resolve(c:Catalog, lib:Library, scope=scopes(c)[2]!) {
  const keys=scopes(c);
  const active=keys.slice(0,keys.indexOf(scope)+1).reverse().find(k=>lib[k]?.rows.length);
  const rows=[...(active ? lib[active]!.rows : [])];
  for(const t of c.tools) if(!rows.some(r=>r.id===t.id)) rows.push({id:t.id,hidden:!!t.hidden});
  return {active,rows};
}
