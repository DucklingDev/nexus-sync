import {expect,it} from "vitest";
import {frameDocument} from "../apps/console/src/Modules";
import {runInNewContext} from "node:vm";
import {MessageChannel,type MessagePort} from "node:worker_threads";

it("loads the sandbox bridge before module code and routes versioned requests and updates",async()=>{
  const html=frameDocument("<main>module</main>");
  expect(html).toContain("connect-src 'none'");
  expect(html).not.toContain("nexus_session_token");
  const source=html.match(/<script>(.*?)<\/script>/s)![1]!;
  let port!:MessagePort;
  const target:any={};
  runInNewContext(source,{MessageChannel,window:target,parent:{
    postMessage(type:string,_to:string,ports:MessagePort[]){
      expect(type).toBe("nexus-console-ready");port=ports[0]!;
    }
  }});
  const sdk=target.NexusConsole;
  const update=new Promise<void>(resolve=>sdk.onChange(resolve));
  let request;
  port.on("message",msg=>{
    request=msg;
    port.postMessage({id:msg.id,value:{version:4}});
    port.postMessage({type:"change"});
  });
  try{
    expect(await sdk.set("prefs",{color:"green"},3)).toEqual({version:4});
    expect(request).toMatchObject({method:"set",input:{key:"prefs",version:3}});
    await update;
  }finally{port.close()}
});
