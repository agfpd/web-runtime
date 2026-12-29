export { agentRows, primaryRuntime, quotaWindows };

// This is a read-only view of the configured endpoints, not a send route.
// Retain the existing live model display on pre-discovery Fleet versions.
function agentRows(p){
  if(p?.intelligence!=='artificial'||!Array.isArray(p.runtimes))return [];
  return p.runtimes.filter(r=>typeof r?.runtime==='string'&&r.runtime&&
    (r.agent===true||r.agent===undefined&&['codex','claude','opencode'].includes(r.runtime)));
}
function primaryRuntime(p,agents,busy){
  const live=agents.filter(r=>r.status==='live');
  const working=live.filter(r=>r.activity==='working');
  if(live.some(r=>r.runtime===busy&&r.activity!=='idle'))return busy;
  const candidates=working.length?working:live;
  return candidates.find(r=>r.runtime===p.last_active_runtime)?.runtime??
    candidates.find(r=>r.runtime===p.default_runtime)?.runtime??candidates[0]?.runtime;
}

// Keep the two slots distinct even when only one of them is known.
function quotaWindows(agent,data,now){
  const rt=agent.runtime;
  const rows=agent.status==='live'&&['codex','claude'].includes(rt)&&Array.isArray(data?.[rt])?data[rt]:[];
  return [300,10080].map(minutes=>{
    const matches=rows.filter(w=>w?.minutes===minutes);
    const w=matches[0];
    if(matches.length===1&&Number.isInteger(w.remaining)&&w.remaining>=0&&w.remaining<=100&&
       Number.isSafeInteger(w.resetAt)&&w.resetAt*1000>now&&w.resetAt*1000<=now+minutes*60000+1000)return w;
    return null;
  });
}
