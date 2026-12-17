const shapes: Record<string,string> = {
  right:"m9 6 6 6-6 6",paperclip:"M21 11 12 20a6 6 0 0 1-8.5-8.5L13 2a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8L15 6",
  "panel-left":"M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM9 3v18",
  monitor:"M4 4h16q2 0 2 2v10H2V6q0-2 2-2ZM12 16v4m-5 0h10",
  phone:"M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2ZM11 18h2",
  refresh:"M21 5v6h-6M3 19v-6h6M4 8a9 9 0 0 1 17 3M3 13a9 9 0 0 0 17 3",
  plus:"M5 12h14M12 5v14",close:"M6 6l12 12M18 6 6 18",
  check:"m4 12 5 5L20 6",up:"m6 15 6-6 6 6",down:"m6 9 6 6 6-6",
  edit:"M14 5l5 5M4 20l4-1L21 6l-4-4L4 15z",search:"M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6",
  grip:"M9 5h.1M15 5h.1M9 12h.1M15 12h.1M9 19h.1M15 19h.1",
  "file-search":"M5 10V2h9l5 5v14h-5M14 2v6h5M10 15a4 4 0 1 1-8 0 4 4 0 1 1 8 0Zm-1 3 3 3",
  "git-fork":"M7 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM21 5a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM14 19a2 2 0 1 1-4 0 2 2 0 1 1 4 0ZM5 7v2q0 3 3 3h8q3 0 3-3V7M12 12v5",
  "layout-dashboard":"M3 3h7v10H3ZM14 3h7v6h-7ZM3 17h7v4H3ZM14 13h7v8h-7Z",
  calendar:"M3 5h18v16H3ZM7 3v4m10-4v4M3 10h18M8 15h1m5 0h1",
  files:"M9 3h8l4 4v10H9ZM16 3v5h5M5 7H3v14h13v-1",
  terminal:"m4 5 7 7-7 7m9 0h8","layout-list":"M3 4h5v6H3Zm0 10h5v6H3ZM12 5h9m-9 4h6m-6 6h9m-9 4h6",
  BratIcon:"M6 7 5 3l6 3h2l6-3-1 4a9 9 0 1 1-12 0Zm3 4v1m6-1v1m-5 4h4",
  bookmark:"M5 21V3h14v18l-7-5Z",sparkles:"m10 4 2.4 6.6L19 13l-6.6 2.4L10 22l-2.4-6.6L1 13l6.6-2.4ZM19 2v6m-3-3h6",
  folder:"M2 5h8l2 3h10v12H2Z",star:"m12 2 3 6 7 1-5 5 1 7-6-3-6 3 1-7-5-5 7-1Z",
  zap:"M14 2 3 14h8l-1 8 11-13h-8Z",heart:"M12 21 3 12C-2 4 8 0 12 7c4-7 14-3 9 5Z",
  home:"m2 11 10-9 10 9m-18-2v12h16V9M9 21v-7h6v7",
  eye:"M2 12Q12-4 22 12 12 28 2 12ZM15 12a3 3 0 1 1-6 0 3 3 0 1 1 6 0",
  sync:"M5 9a7 7 0 0 1 14 1 5 5 0 0 1-1 10H6A6 6 0 0 1 5 9Zm7 7V9m-3 3 3-3 3 3",
  box:"M3 7l9-5 9 5v10l-9 5-9-5ZM3 7l9 5 9-5m-9 5v10"
};
export const icons=["star","bookmark","calendar","zap","heart","home","folder","sparkles","terminal","search"];
export function Glyph({name,size=18}:{name:string;size?:number}){
  const key=name.replace(/^lucide-/,"");
  return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={key==="grip"?3:1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={Object.hasOwn(shapes,key)?shapes[key]:shapes.box}/>
  </svg>
}
