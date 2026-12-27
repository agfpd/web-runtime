import {expect,test} from 'bun:test'
import {readFileSync} from 'node:fs'
import {nativeParser} from '../src/activity.ts'

const html=readFileSync(new URL('../src/client.html',import.meta.url),'utf8')
const fragment=html.match(/\/\/ BEGIN ACTION PHRASES\n([\s\S]+?)\/\/ END ACTION PHRASES/)?.[1]
if(!fragment)throw Error('Missing activity vocabulary')
type View={icon:string,label:string,family:string,state:string}
const {actionIcon,actionView,groupView}=new Function(fragment+'\nreturn {actionIcon,actionView,groupView}')() as {
  actionIcon:(name:string)=>string
  actionView:(s:object,live?:boolean)=>View
  groupView:(steps:object[],live?:boolean)=>Pick<View,'icon'|'label'>
}
const shell={tool:'Shell',outcome:'finished'}
const read={...shell,actionKinds:['read']}
const image={tool:'Action',actionName:'ImageView',outcome:'finished'}

test('action headings: use native metadata and neutral fallbacks, not a script or protected payload',()=>{
  for(const [s,icon,label] of [
    [shell,'terminal','Выполнил команду'],
    [read,'book','Прочитал файл'],
    [{...read,actionKinds:['search']},'search','Искал в файлах'],
    [{...read,actionKinds:['list_files']},'folder','Просмотрел список файлов'],
    [{...read,actionKinds:['search','read']},'book','Читал и искал в файлах'],
    [{tool:'Patch',outcome:'finished'},'pencil','Внёс изменения'],
    [{tool:'Web',webAction:'search',outcome:'finished'},'search','Искал в интернете'],
    [{tool:'Web',webAction:'openPage',outcome:'finished'},'globe','Открыл страницу'],
    [{tool:'MCP',mcpServer:'cua_repl',mcpTool:'js',outcome:'finished'},'monitor','Работал в приложении'],
    [{tool:'MCP',appName:'Figma',outcome:'finished'},'chip','Работал в Figma'],
    [{tool:'MCP',mcpTool:'exec',outcome:'finished'},'chip','Использовал интеграцию'],
    [{tool:'exec',scriptCompleted:true},'terminal','Выполнил сценарий'],
    [image,'images','Просмотрел изображение'],
    [{tool:'future_action',completed:true},'chip','Выполнил действие'],
  ] as const){
    const row=actionView({input:'cat AUTH=SECRET',output:'JavaScript',label:'HIDDEN',title:'HIDDEN',...s})
    expect(row).toMatchObject({icon,label,state:'done'})
    expect(actionIcon(icon)).toContain('aria-hidden="true"')
  }
  for(const key of ['activity','__proto__','constructor','"><script>'])expect(actionIcon(key)).toBe(actionIcon('chip'))
  const raw=actionView({tool:'MCP',appName:'UNKNOWN',mcpTool:'web.search',outcome:'finished'})
  expect(raw.label).toBe('Использовал интеграцию')
})

test('Codex image views without a status have neutral headings, not a guessed success',()=>{
  const parse=nativeParser('codex')!
  parse({type:'session_meta',payload:{id:'session'}})
  parse({type:'event_msg',payload:{type:'task_started',turn_id:'turn'}})
  const view=(id:string,fields={})=>parse({type:'event_msg',payload:{type:'item_completed',
    thread_id:'session',turn_id:'turn',item:{type:'ImageView',id,path:'/tmp/PRIVATE.png',...fields}}})[0]!
  const observed=view('exec-image')
  expect(observed).toMatchObject({tool:'Action',actionName:'ImageView',outcome:'unknown'})
  const neutral={label:'Просмотр изображения',state:'unknown',family:''}
  for(const live of [true,false])expect(actionView(observed,live)).toMatchObject(neutral)
  const [call]=parse({type:'response_item',payload:{type:'function_call',name:'view_image',call_id:'direct',
    arguments:'{"path":"/tmp/PRIVATE.png"}'}})
  expect(actionView(call!,true).state).toBe('running')
  expect(actionView(call!,false)).toMatchObject(neutral)
  expect(actionView(view('exec-error',{status:'failed'}))).toMatchObject(
    {label:'Просмотр изображения · ошибка',state:'error',family:''})
  expect(actionView(view('exec-ok',{status:'completed'}))).toMatchObject(
    {label:'Просмотрел изображение',state:'done',family:'view'})
  for(const s of [shell,{tool:'Patch'},{tool:'image_generation'},{tool:'MCP',mcpTool:'view_image'}])
    expect(actionView({...s,outcome:'unknown'}).label).toEndWith(' · результат неизвестен')
  expect(actionView({tool:'apply_patch'}).label).toEndWith(' · применение не подтверждено')
})

test('only compatible completed actions form a group, counting invocations, not distinct files',()=>{
  expect(actionView(read).family).toBeTruthy()
  expect(actionView(read).family).not.toBe(actionView(shell).family)
  for(const [n,word] of [[2,'команды'],[5,'команд'],[11,'команд'],[14,'команд'],[21,'команду'],[24,'команды'],[112,'команд']] as const)
    expect(groupView(Array(n).fill(shell)).label).toBe('Выполнил '+n+' '+word)
  expect(groupView([read,read])).toEqual({icon:'book',label:'Читал файлы 2 раза'})
  expect(groupView([read,shell,{...read,actionKinds:['search']},shell])).toEqual(
    {icon:'book',label:'Изучал файлы и выполнил 2 команды'})
  expect(groupView([{...read,actionKinds:['list_files']},read,{...read,actionKinds:['search']}])).toEqual(
    {icon:'book',label:'Изучал файлы'})
  expect(groupView([{tool:'Patch',outcome:'finished'},shell])).toEqual({icon:'pencil',label:'Редактировал файлы и выполнил команду'})
  expect(groupView([image,image,image])).toEqual({icon:'images',label:'Просмотрел 3 изображения'})
})

test('unknown, waiting and failed actions never fold into a successful group',()=>{
  const step={tool:'exec_command'}
  expect(actionView(step,true)).toMatchObject({state:'running',family:'',label:'Выполняю команду'})
  expect(actionView({...step,completed:true},true)).toMatchObject({state:'done',label:'Выполнил команду'})
  for(const s of [step,{...shell,outcome:'unknown',completed:true},{tool:'apply_patch',completed:true},
    {tool:'Patch',output:'applied'},{tool:'exec',completed:true,scriptCompleted:false},{tool:'wait',output:'Script running with cell ID abc'}])
    expect(actionView(s,false)).toMatchObject({state:'unknown',family:''})
  for(const s of [{...read,isError:true},{tool:'session.error'},{tool:'Patch',outcome:'failed'}])
    expect(actionView(s,true)).toMatchObject({state:'error',family:''})
  for(const s of [{tool:'permission'},{tool:'IAP',outbound:true,outcome:'pending'},{tool:'IAP',outbound:true,outcome:'queued'}])
    expect(actionView(s,true)).toMatchObject({state:'pending',family:''})
})

test('helper lifecycle uses only phase-tagged summaries and translates the fixed counters',()=>{
  const step={kind:'text',phase:'helper',text:'Помощник · Завершено · JavaScript ×2, Shell ×11, Action, raw=HIDDEN'}
  const view=actionView(step)
  expect(view).toMatchObject({icon:'users',family:'',label:'Помощник завершил работу · 2 сценария, 11 команд, 1 действие'})
  expect(actionView({...step,phase:'commentary'}).icon).not.toBe('users')
})

test('helper labels use only public display names, typed interactions and fixed counters',()=>{
  const label=(value:string)=>actionView({kind:'text',phase:'helper',text:'Помощник · '+value}).label
  expect(label('Запущен · Агент: Station')).toBe('Запустил агента Station')
  expect(label('Взаимодействие · Агент: Station')).toBe('Взаимодействие с агентом Station')
  expect(label('Сообщение · Агент: Integration')).toBe('Сообщение агенту Integration')
  expect(label('Дополнение · Агент: Integration')).toBe('Дополнение агенту Integration')
  expect(label('Завершено · Shell ×3, MCP · Агент: Voice limits')).toBe('Voice limits завершил работу · 3 команды, 1 вызов интеграции')
  for(const name of ['Voice_limits','/root/station','<img>','Station\n','Token abc','Deadbeef',
    'Api key','Secret','X'.repeat(40),'A'+'x'.repeat(32),'Station · Prompt'])
    expect(label('Запущен · Агент: '+name)).toBe('Запустил помощника')
  expect(label('Запущен')).toBe('Запустил помощника')
  expect(label('HIDDEN · Агент: Station')).toBe('Действие помощника')
})
