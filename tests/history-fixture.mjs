// Synthetic Codex CLI journal + Fleet. Attached only to a disposable Web.
// Journal records are data: none of the sample commands or requests execute.
import assert from 'node:assert/strict'
import {execFileSync,spawn} from 'node:child_process'
import {createHash,randomUUID as uuid} from 'node:crypto'
import {once} from 'node:events'
import {appendFileSync,mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,utimesSync,writeFileSync} from 'node:fs'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {dirname,join,resolve} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'

const ts=(at=Date.now())=>new Date(at).toISOString()
const lines=(...rows)=>rows.map(row=>JSON.stringify(row)+'\n').join('')
const write=(file,data)=>{
  mkdirSync(dirname(file),{recursive:true})
  writeFileSync(file,data,{mode:0o600})
}
const listen=async server=>{
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  return server.address().port
}
export const text={
  request:'Как изменилась скорость загрузки за неделю?',
  start:'Сверю замеры за две недели. Начну с исходных таблиц, чтобы не смешать мобильные и настольные браузеры.',
  findings:'На телефонах медиана снизилась. Проверю число замеров и пересчитаю разницу.',
  ask:'Проверь, совпадают ли размеры выборок за обе недели.',
  reply:'В каждой выборке по 240 замеров. Пропусков нет.',
  final:'Медиана загрузки на телефонах снизилась с 2,0 до 1,6 с. Это на 20% быстрее. В обеих выборках по 240 замеров.',
  graph:'Покажи график и пришли итог отдельно.',
  media:'Медиана по дням. Высота столбца — время загрузки.',
  followup:'Уточни, что сравнивали только телефоны.',
  summary:'Только телефоны: −0,4 с за неделю.',
  error:'А что на планшетах?',
  audit:'Проверь весь отчёт и методику перед публикацией.',
  audited:'Сверил исходные замеры, расчёт медианы и подписи графика. Данные совпадают.'
}
const envelope=(from,runtime,message,photos=[])=>[
  '<iap from="'+from+'" runtime="'+runtime+'" intelligence="'+(runtime==='web'?'natural':'artificial')+'" ts="'+ts().slice(11,19)+'">',
  '<msg>'+message+'</msg>',photos.length?'<attachments>'+photos.join('\n')+'</attachments>':'','</iap>\n'
].join('\n')
const record=(type,payload)=>({type,timestamp:ts(),payload})
const event=(type,data={})=>record('event_msg',{type,...data})
const response=(type,data)=>record('response_item',{type,...data})
const tokens=n=>event('token_count',{info:{last_token_usage:{input_tokens:n}}})
const long=Array.from({length:240},(_,i)=>String(i+1).padStart(3,'0')+'  mobile  '+(1580+i%41)+' ms').join('\n')

// Pre-existing legacy records outside the current session window exercise
// "load earlier" without filling the initial viewport with artificial rows.
function archive(history){
  const from=Date.now()-86400000
  const turns=[],messages=[]
  for(let i=0;i<24;i++){
    const startedAt=from+i*60000,id=2*i+1
    messages.push({peer:'alpha',id,dir:'out',ts:ts(startedAt-1000),text:'Сверь выборку №'+(i+1)+'.'},
      {peer:'alpha',id:id+1,dir:'in',runtime:'codex',ts:ts(startedAt+4000),text:'В выборке №'+(i+1)+' десять замеров.'})
    turns.push({id:'alpha:'+startedAt,peer:'alpha',runtime:'codex',afterId:id,startedAt,endedAt:startedAt+3200,
      durationMs:3200,tokens:1200,steps:[{kind:'text',at:startedAt+800,text:'Проверяю таблицу.'},
        {tool:'exec_command',input:'wc -l sample.csv',output:'10',at:startedAt+900}]})
  }
  write(join(history,'messages.jsonl'),lines(...messages))
  write(join(history,'turns.jsonl'),lines(...turns))
}

export async function fixture(pkg,mode='detailed',late=false,fixtureKey){
  assert(['standard','detailed'].includes(mode))
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'web-history-')))
  const root=join(dir,'root'),owner=join(dir,'demo'),sink=join(dir,'fake-iap')
  const env={HOME:dir,TMPDIR:dir,IAPEER_ROOT:root,IAPEER_BIN_DIR:join(dir,'bin'),IAPEER_TEST_SANDBOX:'1',
    IAP_BIN:sink,WEB_RUNTIME_IAP_BIN:sink,WEB_RUNTIME_IAPEER_BIN:sink,PATH:'/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin'}
  const peers=['alpha','reviewer'].map(personality=>({personality,intelligence:'artificial',default_runtime:'codex',
    runtimes:['codex'],cwd:join(dir,personality)}))
  let child,timer,turn
  const fleet=createServer((req,res)=>{
    if(req.url.startsWith('/fleet/v1/events')){
      res.writeHead(200,{'Content-Type':'text/event-stream'});res.write(': ready\n\n');return
    }
    const rows=peers.map(p=>({...p,runtimes:[{runtime:'codex',status:'live',activity:timer&&p.personality==='alpha'?'working':'idle'}]}))
    res.setHeader('Content-Type','application/json')
    res.end(JSON.stringify({peers:rows,approvals:[],notices:[]}))
  })
  async function shutdown(){
    clearInterval(timer)
    if(child?.exitCode===null&&child.signalCode===null){
      const ended=once(child,'exit');child.kill('SIGTERM');await ended
    }
    fleet.closeAllConnections();fleet.close()
    rmSync(dir,{recursive:true,force:true})
  }
  try{
    if(fixtureKey){
      assert(Buffer.isBuffer(fixtureKey)&&fixtureKey.length===32)
      env.IAPEER_OWNER_ACTION_KEY_FILE=join(dir,'owner-test-key')
      write(env.IAPEER_OWNER_ACTION_KEY_FILE,fixtureKey.toString('hex'))
    }
    const history=join(root,'runtimes','web','history')
    const pane=join(root,'logs/lifecycle/codex-alpha.log')
    const parent=uuid(),rollout=id=>join(dir,'.codex/sessions/rollout-'+id+'.jsonl')
    const meta=(id,extra={})=>record('session_meta',{id,session_id:id,cwd:peers[0].cwd,source:'cli',thread_source:'user',...extra})
    const append=(...rows)=>appendFileSync(rollout(parent),lines(...rows))
    const item=data=>event('item_completed',{thread_id:parent,turn_id:turn,item:{id:'exec-'+uuid(),...data}})
    const comment=(value,phase='commentary')=>item({type:'AgentMessage',phase,content:[{type:'Text',text:value}]})
    // Deliberately unmanaged CLI: no delivery proof. A transcript-only
    // peer envelope is legacy work, not a verified message or file grant.
    const inbound=(from,runtime,value)=>item({type:'UserMessage',content:[{type:'text',text:envelope(from,runtime,value)}]})
    const send=(personality,runtime,message,result={})=>item({type:'McpToolCall',server:'iapeer',tool:'send_to_peer',
      status:'completed',arguments:{personality,runtime,message},
      result:{structuredContent:{ok:true,delivered_to:{personality,runtime},...result}}})
    const shell=(cmd,output,type,exit=0)=>item({type:'CommandExecution',command:['/bin/sh','-c',cmd],
      parsed_cmd:type?[{type}]:[],aggregated_output:output,status:exit?'failed':'completed',exit_code:exit})

    for(const p of peers)mkdirSync(p.cwd)
    write(join(owner,'.iapeer/peer-profile.json'),lines({personality:'demo',default_runtime:'web',runtimes:['web'],intelligence:'natural'}))
    write(join(root,'peers-profiles.json'),lines({peers}))
    write(join(root,'state/iapeer/router.json'),lines({tcp:'http://127.0.0.1:'+await listen(fleet),fleet:1}))
    write(join(root,'logs/iapeer/turns.log'),'')
    write(join(history,'tool-mode'),mode+'\n')
    archive(history)
    write(rollout(parent),lines(meta(parent)))
    writeFileSync(sink,`#!/bin/sh
set -eu
case "$1" in
  submission) [ "$*" = 'submission --protocol --binary-only --dialog' ] || exit 1; echo '{"version":2,"ready":false}';;
  live-runtime) echo codex;;
  send)
    [ "$2:$3" = alpha:--message-file ] && [ "$PEER_IDENTITY:$PEER_RUNTIME" = web-demo:web ] || exit 1
    /bin/cat "$4" > "$HOME/received"
    echo delivered;;
  *) exit 1;;
esac
`,{mode:0o700})
    const bars=[190,182,170,174,166,156,152].map((h,i)=>
      'drawbox=x='+(28+i*83)+':y='+(235-h)+':w=48:h='+h+':color=0x5edacc:t=fill')
    const png=execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','color=c=0x162c50:s=600x260',
      '-vf',bars.join(','),'-frames:v','1','-f','image2pipe','-c:v','png','pipe:1'],{cwd:dir})
    const photo=join(root,'state/iapeer/attachments/demo',createHash('sha256').update(png).digest('hex'),'weekly.png')
    write(photo,png)
    const probe=createServer(),port=await listen(probe),origin='http://127.0.0.1:'+port
    await new Promise(done=>probe.close(done))
    child=spawn(execFileSync('which',['bun'],{encoding:'utf8'}).trim(),
      [resolve(pkg,'src/cli.ts'),'run','--port',String(port)],{env,cwd:owner,stdio:['pipe','ignore','pipe']})
    let stderr=''
    child.stderr.on('data',b=>stderr=(stderr+b).slice(-2500))
    for(let i=0;;i++){
      assert(i<80&&child.exitCode===null,stderr)
      const info=await fetch(origin+'/api/meta').then(r=>r.json()).catch(()=>null)
      if(info?.owner==='demo'){console.log('Web',info.version,origin);break}
      await wait(125)
    }
    // Send from the fixture over HTTP (as another tab), not by replacing
    // the operator's draft. The subprocess can only write to the fake sink.
    async function ask(message,start=true){
      const r=await fetch(origin+'/api/send',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({peer:'alpha',message})})
      assert((await r.json()).ok)
      assert.equal(readFileSync(join(dir,'received'),'utf8'),message)
      if(start){
        turn=uuid()
        appendFileSync(join(root,'logs/iapeer/turns.log'),'ev=turn-started personality=alpha runtime=codex at='+Date.now()+'\n')
        append(event('task_started',{turn_id:turn,root_turn_id:turn}))
        write(pane,'working')
        timer=setInterval(()=>{const t=new Date();utimesSync(pane,t,t)},450)
      }
      append(inbound('demo','web',message))
    }
    function end(answer=''){
      if(answer)append(response('message',{role:'assistant',phase:'final_answer',content:[{type:'output_text',text:answer}]}),
        comment(answer,late?null:'final_answer'))
      append(event('task_complete',{turn_id:turn,root_turn_id:turn,last_agent_message:answer}))
      clearInterval(timer);timer=null
    }
    // The journal receipt may reach the client before or after the actual
    // chat message. Exercise both orders deliberately; no fake browser state.
    async function reply(message,files=[]){
      if(!files.length){append(send('demo','web',message));await wait(60)}
      child.stdin.write(envelope('alpha','codex',message,files))
      if(files.length){await wait(60);append(send('demo','web',message))}
    }
    const shellId=uuid(),helper=uuid(),subtask=uuid()
    const stages={
      async live(){
        await ask(text.request)
        append(comment(text.start),response('reasoning',{summary:[{type:'summary_text',text:'DO_NOT_SHOW_REASONING'}]}),
          shell('cat previous.csv','mobile  2000 ms','read'),shell('cat current.csv',long,'read'),tokens(12418))
      },
      running(){
        append(comment(text.findings),response('function_call',{name:'exec_command',call_id:shellId,
          arguments:JSON.stringify({cmd:'node compare.mjs --mobile'})}))
      },
      compared(){
        append(response('function_call_output',{call_id:shellId,output:'2000 ms → 1600 ms (-20%)'}),
          item({type:'Extension',kind:'web.search',status:'completed',action:{type:'search',query:'медиана времени загрузки'}}),
          item({type:'FileChange',status:'completed',changes:{'report.md':{type:'update',unified_diff:'@@ -1 +1 @@\n-2000 ms\n+1600 ms'}}}),
          item({type:'SubAgentActivity',kind:'started',agent_thread_id:helper}),send('reviewer','codex',text.ask))
      },
      checked(){
        write(rollout(helper),lines(meta(helper,{source:{subagent:{thread_spawn:{parent_thread_id:parent,depth:1}}},
          thread_source:'subagent',parent_thread_id:parent,session_id:parent}),
          event('task_started',{turn_id:subtask,root_turn_id:turn}),
          event('item_completed',{thread_id:helper,turn_id:subtask,item:{type:'CommandExecution',id:'exec-'+uuid(),
            command:['sh','-c','DO_NOT_SHOW_CHILD'],exit_code:0}}),tokens(73700),
          event('task_complete',{turn_id:subtask,root_turn_id:turn})))
        append(inbound('reviewer','codex',text.reply),item({type:'SubAgentActivity',kind:'completed',agent_thread_id:helper,
          id:'subagent-completed-'+subtask}),tokens(198802))
      },
      final(){end(text.final)},
      async next(){
        await ask(text.graph)
        append(comment('Построю график из дневных медиан.'),shell('node bars.mjs','weekly.png'),tokens(8456))
      },
      photo(){return reply(text.media,[photo])},
      async interrupt(){await ask(text.followup,false);append(shell('wc -l mobile.csv','240'))},
      async answers(){await reply(text.summary);end()},
      async problem(){
        await ask(text.error)
        append(shell('cat tablets.csv','No such file','read',1),
          send('reviewer','codex','Есть замеры для планшетов?',{acceptance:'pending'}),tokens(9012))
        end()
      },
      async marathon(){
        await ask(text.audit)
        append(comment('Сопоставлю отчёт с выборками и проверю формулу по справочнику.'))
        // Reproduce the nested shape of functions.exec: its request, an
        // independent native action and the wrapper result, in that order.
        for(const [i,[type,cmd,output]] of [
          ['list_files','ls tables','previous.csv current.csv'],
          ['read','cat tables/previous.csv','2000 ms'],
          ['read','cat tables/current.csv','1600 ms'],
          ['search','rg mobile report.md','mobile  1.6s'],
          ['search','rg mobile graph.json','mobile'],
          ['web','расчёт медианы выборки','Медиана'],
          ['web','web performance median','Performance'],
          ['read','cat compare.mjs','median(current)'],
          ['','node compare.mjs','-20%'],
          ['','node validate.mjs','Passed'],
          ['search','rg median report.md','median 1600 ms'],
          ['read','cat report.md','median 1600 ms'],
          ['','git diff --check','OK']
        ].entries()){
          const call_id='call-'+uuid()
          const input=type==='web'?'text(await tools.web__run('+JSON.stringify({search_query:[{q:cmd}]})+'))':
            'text(await tools.exec_command('+JSON.stringify({cmd})+'))'
          const request=response('custom_tool_call',{name:'exec',call_id,input})
          const childAction=type==='web'
            ?item({type:'Extension',kind:'web.search',status:'completed',action:{type:'search',query:cmd}})
            :shell(cmd,output,type)
          append(request,childAction,
            response('custom_tool_call_output',{call_id,output:'Script completed\n'+output}))
          if(i===6)append(comment('Методика подходит. Осталось сверить расчёты и график.'))
        }
        append(tokens(36251))
      },
      finish(){end(text.audited)}
    }
    // Split the two delivery channels for the late-arrival regression.
    // Neither call contacts a real peer or inserts any browser-side state.
    const delivery={
      async begin(question,note){await ask(question);append(comment(note))},
      // One journal write, not sixty Playwright round trips. The real
      // watcher, projection, SSE and browser decide how to split the work.
      burst(){append(...Array.from({length:60},(_,i)=>shell('node sample-'+i+'.mjs','ok')),tokens(60123))},
      end,
      receipt(message){append(send('demo','web',message));end()},
      preview(message){
        append(send('reviewer','codex',message),inbound('reviewer','codex',message),
          send('reviewer','codex','launch.env NO_DISCLOSURE'))
        end()
      },
      inbound(message){child.stdin.write(envelope('alpha','codex',message))}
    }
    return {origin,stages,delivery,shutdown}
  }catch(e){await shutdown();throw e}
}
