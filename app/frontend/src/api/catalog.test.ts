import { test } from "node:test";
import assert from "node:assert/strict";
import { createCache } from "./cache.ts";
import { orderRows } from "../features/search/store.ts";
import type { Note } from "../shared/types.ts";
import type { Outcome } from "../shared/call.ts";

const row = {id:"id",path:"a.md",title:"a",tags:[],mtime:4,created:"",updated:"",preview:"preview"};
const list = async () => ({ok:true as const,data:{gen:1,notes:[row]}});

test("catalog: no eager body, coalesced reads and stale result rejection", async () => {
  let calls=0;
  let resolve!: (value:Outcome<Note>)=>void;
  const pending = new Promise<Outcome<Note>>(done => {resolve=done;});
  const cache=createCache(list,()=>1,()=>{calls++;return pending;});
  assert.ok((await cache.load()).ok);
  assert.equal(cache.get(row.path)?.body,undefined);
  const first=cache.ensure(row);
  const second=cache.ensure(row);
  assert.equal(calls,1);
  cache.add({...row,mtime:5,body:"new"});
  resolve({ok:true,data:{...row,body:"old"}});
  assert.equal((await first).ok,false);
  assert.equal((await second).ok,false);
  assert.equal(cache.get(row.path)?.body,"new");
});

test("catalog: retry, eviction and protected draft",async()=>{
  let attempt=0;
  const cache=createCache(list,()=>1,async entry=>++attempt===1 ? {ok:false,code:2003,message:"read"} : {ok:true,data:{...entry,body:"loaded"}});
  await cache.load();
  assert.equal((await cache.ensure(row)).ok,false);
  assert.ok((await cache.ensure(row)).ok);
  for(let i=0;i<24;i++) cache.add({...row,path:`${i}.md`,body:"text"});
  cache.trim(n=>n.path===row.path);
  assert.equal(cache.get(row.path)?.body,"loaded");
  assert.equal(cache.get("0.md")?.body,undefined);
  assert.equal(cache.all().filter(n=>n.body!==undefined).length,21);
  cache.trim(()=>false);
  assert.equal(cache.get(row.path)?.body,undefined);
  assert.ok((await cache.ensure(row)).ok);
});

test("catalog: remote matches preserve title, exact, prefix and substring order",()=>{
  const rows=[0,1,2,3].map(i=>({i,searchTitle:i===3?"text":"",searchTags:"",searchBody:"",updated:""}));
  assert.deepEqual(orderRows(rows,"text",r=>r.i===3?undefined:r.i).map(r=>r.i),[3,2,1,0]);
});
