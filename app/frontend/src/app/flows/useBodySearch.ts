import { useEffect, useState } from "react";
import type { Api } from "../../api/index.ts";
import type { NoteRow } from "../../features/library/index.ts";
import { messageOf } from "../../shared/errors.ts";

/** 查询更替时停止发新批次，旧结果不能参与本次排序。 */
export function useBodySearch(api: Api, rows: readonly NoteRow[], query: string, report: (message:string) => void) {
  const needle = query.trim().toLowerCase();
  const [result,setResult] = useState<{rows: WeakRef<readonly NoteRow[]>; needle:string; hits: Map<string,number>}>();
  useEffect(() => {
    if (!needle || !rows.length) return;
    let current = true;
    async function run() {
      const pending = rows.filter(row => api.cache.get(row.path)?.body === undefined);
      const hits = new Map<string,number>();
      let failed = false;
      for (let offset=0; offset<pending.length; offset+=32) {
        if (!current) return;
        const targets = pending.slice(offset,offset+32).map(({id,path,mtime})=>({id,path,baseMtime:mtime}));
        const batch = await api.searchBodies(needle,targets);
        if (!current) return;
        if (!batch.ok) {report(batch.message);return;}
        failed ||= batch.data.failed > 0;
        for (const [path,score] of Object.entries(batch.data.hits)) hits.set(path,score);
        if (offset===0 || offset+32>=pending.length || offset%512===0) setResult({rows:new WeakRef(rows),needle,hits:new Map(hits)});
      }
      if (failed && current) report(messageOf(2003));
    }
    const timer = setTimeout(()=>void run(),150);
    return () => {current=false;clearTimeout(timer);};
  },[api,needle,rows,report]);
  return result?.rows.deref()===rows && result.needle===needle ? result.hits : undefined;
}
