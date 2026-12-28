export { actionIcon, actionView, groupView, actionState, actionCount, helperView, localActivity };
// BEGIN ACTION PHRASES
// One optical grid for all rows. Neither paths nor labels interpolate tool data.
const actionPaths={
  book:'M8 4C6 2.5 4 2 1.5 2v10c2.5 0 4.5.5 6.5 2 2-1.5 4-2 6.5-2V2C12 2 10 2.5 8 4v10',
  search:'M11.5 6.75a4.75 4.75 0 1 1-9.5 0 4.75 4.75 0 1 1 9.5 0ZM10.25 10.25 14 14',
  terminal:'M4 2.5h8a2.5 2.5 0 0 1 2.5 2.5v6a2.5 2.5 0 0 1-2.5 2.5H4A2.5 2.5 0 0 1 1.5 11V5A2.5 2.5 0 0 1 4 2.5ZM4.75 6 7 8l-2.25 2M8.75 10h2.5',
  pencil:'M2 14l1-4 8-8a2.12 2.12 0 0 1 3 3l-8 8-4 1ZM9.5 3.5l3 3',
  globe:'M14.5 8a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM1.5 8h13M8 1.5C4.5 5 4.5 11 8 14.5 11.5 11 11.5 5 8 1.5Z',
  images:'M5 3.5V3a1.5 1.5 0 0 1 1.7-1.5l6.7 1a1.5 1.5 0 0 1 1.2 1.7l-.8 5.3M2 12.8l-.7-5.5a1.5 1.5 0 0 1 1.3-1.7l7-1a1.5 1.5 0 0 1 1.7 1.3l.7 5.5a1.5 1.5 0 0 1-1.3 1.7l-7 1A1.5 1.5 0 0 1 2 12.8ZM2.2 12.6 5 9.5l2 1.6 2.5-2.7 2 1.7',
  monitor:'M4 2h8a2.5 2.5 0 0 1 2.5 2.5V9a2.5 2.5 0 0 1-2.5 2.5H4A2.5 2.5 0 0 1 1.5 9V4.5A2.5 2.5 0 0 1 4 2ZM8 11.5V14m-3 0h6',
  folder:'M1.5 5a2 2 0 0 1 2-2h2l2 2h5a2 2 0 0 1 2 2v4a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2Z',
  users:'M8.5 5.25a2.75 2.75 0 1 1-5.5 0 2.75 2.75 0 1 1 5.5 0ZM1.25 13.25a4.5 3.25 0 0 1 9 0M11 2.75a2.75 2.75 0 0 1 0 5M12.25 10.25a3.5 3 0 0 1 2.5 3',
  hourglass:'M3 1.75h10M3 14.25h10M4 1.75v1.5C4 5.5 6 7 7 8c-1 1-3 2.5-3 4.75v1.5m8-12.5v1.5C12 5.5 10 7 9 8c1 1 3 2.5 3 4.75v1.5',
  chip:'M3 5a2 2 0 0 1 2-2h6a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2ZM6 1v2m4-2v2M6 13v2m4-2v2M1 6h2m-2 4h2m10-4h2m-2 4h2M6.25 6.25h3.5v3.5h-3.5Z',
  'arrow-in':'M14 8H2m5-5L2 8l5 5',
  'arrow-out':'M2 8h12m-5-5 5 5-5 5',
};
function actionIcon(name){
  const path=Object.hasOwn(actionPaths,name)?actionPaths[name]:actionPaths.chip;
  return '<svg class="action-icon" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="'+path+'"/></svg>';
}
function actionCount(n,one,few,many){
  const tail=n%10;
  return n+' '+(n%100>=11&&n%100<=14?many:tail===1?one:tail>=2&&tail<=4?few:many);
}
function actionTimes(n){return actionCount(n,'раз','раза','раз')}

// Each count refers to observed operations, not a guessed number of files,
// matches or pages. Only completed rows with an explicit plural may group.
// [icon, in progress, finished, neutral, optional group]
const actionPhrases={
  shell:['terminal','Выполняю команду','Выполнил команду','Команда',n=>'Выполнил '+actionCount(n,'команду','команды','команд')],
  read:['book','Читаю файл','Прочитал файл','Чтение файла',n=>'Читал файлы '+actionTimes(n)],
  explore:['book','Читаю и ищу в файлах','Читал и искал в файлах','Чтение и поиск'],
  browse:['book','Просматриваю и читаю файлы','Просматривал и читал файлы','Просмотр и чтение файлов'],
  search:['search','Ищу в файлах','Искал в файлах','Поиск в файлах',n=>'Искал в файлах '+actionTimes(n)],
  list:['folder','Просматриваю файлы','Просмотрел список файлов','Список файлов',n=>'Просматривал файлы '+actionTimes(n)],
  edit:['pencil','Редактирую файлы','Внёс изменения','Изменения',n=>'Редактировал файлы '+actionTimes(n)],
  add:['pencil','Добавляю файлы','Добавил файлы','Добавление файлов',n=>'Добавлял файлы '+actionTimes(n)],
  remove:['pencil','Удаляю файлы','Удалил файлы','Удаление файлов',n=>'Удалял файлы '+actionTimes(n)],
  write:['pencil','Записываю файл','Записал файл','Запись файла',n=>'Записывал файлы '+actionTimes(n)],
  patch:['pencil','Запрашиваю изменения','Запросил изменения','Запрос изменений'],
  webSearch:['search','Ищу в интернете','Искал в интернете','Поиск в интернете',n=>'Искал в интернете '+actionTimes(n)],
  webOpen:['globe','Открываю страницу','Открыл страницу','Открытие страницы',n=>'Открыл '+actionCount(n,'страницу','страницы','страниц')],
  webFind:['search','Ищу на странице','Искал на странице','Поиск на странице',n=>'Искал на странице '+actionTimes(n)],
  web:['globe','Работаю с сайтом','Работал с сайтом','Работа с сайтом'],
  view:['images','Просматриваю изображение','Просмотрел изображение','Просмотр изображения',n=>'Просмотрел '+actionCount(n,'изображение','изображения','изображений')],
  draw:['images','Создаю изображение','Создал изображение','Создание изображения',n=>'Создавал изображения '+actionTimes(n)],
  script:['terminal','Выполняю сценарий','Выполнил сценарий','Сценарий',n=>'Выполнил '+actionCount(n,'сценарий','сценария','сценариев')],
  wait:['hourglass','Жду результат','Получил результат','Ожидание результата'],
  pause:['hourglass','Жду','Сделал паузу','Пауза'],
  permission:['hourglass','Жду подтверждения','Получил ответ на запрос','Запрос разрешения'],
  input:['terminal','Обращаюсь к процессу','Обратился к процессу','Обращение к процессу'],
  computer:['monitor','Работаю в приложении','Работал в приложении','Работа в приложении'],
  memory:['search','Ищу в памяти','Искал в памяти','Поиск в памяти',n=>'Искал в памяти '+actionTimes(n)],
  tools:['search','Ищу инструмент','Искал инструмент','Поиск инструмента',n=>'Искал инструмент '+actionTimes(n)],
  helper:['users','Запрашиваю помощь','Запросил помощь','Запрос помощи'],
  consult:['users','Обращаюсь к помощнику','Обратился к помощнику','Работа с помощником'],
  message:['arrow-out','Отправляю сообщение','Отправил сообщение','Отправка сообщения'],
  compact:['book','Сжимаю контекст','Сжал контекст','Сжатие контекста'],
  integration:['chip','Использую интеграцию','Использовал интеграцию','Вызов интеграции'],
  generic:['chip','Выполняю действие','Выполнил действие','Действие'],
};
function actionType(s){
  const tool=s.tool, kinds=Array.isArray(s.actionKinds)?s.actionKinds:[];
  if(s.outbound||tool==='send_to_peer')return 'message';
  if(tool==='Computer Use'||s.mcpServer==='cua_repl'&&s.mcpTool==='js')return 'computer';
  if(tool==='MCP'||s.mcpServer||s.mcpTool)return s.mcpServer==='iapeer_memory'&&s.mcpTool==='memory_search'?'memory':'integration';
  if(tool==='Web'){
    if(s.webAction==='openPage')return 'webOpen';
    if(s.webAction==='findInPage')return 'webFind';
    return s.webAction==='search'?'webSearch':'web';
  }
  if(tool==='Shell'){
    if(kinds.includes('read'))return kinds.includes('search')?'explore':kinds.includes('list_files')?'browse':'read';
    if(kinds.includes('search'))return 'search';
    if(kinds.includes('list_files'))return 'list';
    return 'shell';
  }
  if(tool==='Patch'){
    if(kinds.length===1&&kinds[0]==='add')return 'add';
    if(kinds.length===1&&kinds[0]==='delete')return 'remove';
    return 'edit';
  }
  switch(tool==='Action'?s.actionName:tool){
    case 'Read':case 'read':return 'read';
    case 'Grep':case 'grep':case 'file_search_call':return 'search';
    case 'Glob':case 'glob':case 'list':return 'list';
    case 'Write':case 'write':return 'write';
    case 'Edit':case 'edit':case 'NotebookEdit':case 'patch':return 'edit';
    case 'apply_patch':return 'patch';
    case 'Bash':case 'bash':case 'shell':case 'exec_command':return 'shell';
    case 'write_stdin':return 'input';
    case 'exec':case 'js':return 'script';
    case 'sleep':case 'clock.sleep':return 'pause';
    case 'wait':case 'wait_agent':return 'wait';
    case 'permission':return 'permission';
    case 'tool_search':case 'ToolSearch':return 'tools';
    case 'WebSearch':case 'websearch':case 'web_search_call':return 'webSearch';
    case 'WebFetch':case 'webfetch':return 'webOpen';
    case 'ImageView':case 'view_image':return 'view';
    case 'image_generation':case 'image_generation_call':return 'draw';
    case 'spawn_agent':return 'helper';
    case 'Task':case 'task':case 'Agent':case 'send_message':case 'followup_task':return 'consult';
    case 'compact':return 'compact';
    default:return 'generic';
  }
}
function actionState(s,live){
  if(s.isError||s.outcome==='failed')return 'error';
  if(s.outcome==='pending'||s.outcome==='queued')return 'pending';
  if(s.outcome==='unknown')return 'unknown';
  // A patch request result is not evidence of a successful FileChange.
  if(s.tool==='apply_patch')return 'unknown';
  if(s.outcome==='finished'||s.outcome==='accepted')return 'done';
  if(s.tool==='Patch')return 'unknown';
  if(s.outbound||s.tool==='send_to_peer')return live&&!s.completed?'pending':'unknown';
  // The wrapper can return a background handle without finishing the script.
  if((s.tool==='exec'||s.tool==='wait')&&!s.mcpTool&&!s.mcpServer){
    if(s.scriptCompleted||s.output?.startsWith('Script completed\n'))return 'done';
  }else if(s.completed||s.output!==undefined)return 'done';
  return live?s.tool==='permission'?'pending':'running':'unknown';
}
// Parse only the fixed public vocabulary. Never display raw helper text,
// a native task path, call id or anything from tool arguments.
function helperView(text){
  const parts=typeof text==='string'?text.split(' · '):[];
  const kind=parts[0]==='Помощник'?parts[1]:null;
  const named=(parts.length===3||kind==='Завершено'&&parts.length===4)&&
    /^Агент: ([A-Z][a-z0-9]*(?: [a-z0-9]+)*)$/.exec(parts.at(-1));
  const id=named?.[1];
  const name=id&&id.length<=32&&!/(?:^| )(?:sk |pk |gh[pousr] |github pat |xox[baprs] |akia|aiza|eyj|access ?key|api ?key|private ?key|password|passwd|secret|token|bearer|authorization|credentials?)|[a-f0-9]{8}/i.test(id)?id:'';
  const to=name?'агенту '+name:'помощнику';
  if(kind==='Запущен')return {kind,name,label:name?'Запустил агента '+name:'Запустил помощника'};
  if(kind==='Сообщение'||kind==='Дополнение')return {kind,name,label:kind+' '+to};
  if(kind==='Взаимодействие')return {kind,name,label:'Взаимодействие с '+(name?'агентом '+name:'помощником')};
  if(kind!=='Завершено')return {kind:'Действие',name:'',label:'Действие помощника'};
  const counts=[];
  for(const item of (parts[2]||'').split(', ')){
    const m=/^(JavaScript|Shell|MCP|Web|Patch|Action)(?: ×([1-9]\d{0,5}))?$/.exec(item);
    if(!m)continue;
    const units={JavaScript:['сценарий','сценария','сценариев'],Shell:['команда','команды','команд'],
      MCP:['вызов интеграции','вызова интеграций','вызовов интеграций'],Web:['веб-запрос','веб-запроса','веб-запросов'],
      Patch:['правка','правки','правок'],Action:['действие','действия','действий']};
    counts.push(actionCount(Number(m[2]||1),...units[m[1]]));
  }
  return {kind,name,label:(name||'Помощник')+' завершил работу'+(counts.length?' · '+counts.join(', '):'')};
}
function actionView(s,live){
  if(s.kind==='text'&&s.phase==='helper')return {icon:'users',label:helperView(s.text).label,state:'done',family:''};
  if(s.tool==='interrupt')return {icon:'hourglass',label:'Работа прервана',state:'unknown',family:''};
  if(s.tool==='session.error')return {icon:'terminal',label:'Ошибка сеанса',state:'error',family:''};
  const type=actionType(s), state=actionState(s,live);
  const [icon,running,done,neutral,group]=actionPhrases[type];
  let label=state==='running'?running:state==='done'?done:neutral;
  if(state==='error')label+=' · ошибка';
  // Codex ImageView can record only a path. Keep the unknown state for
  // disclosure and grouping, but give the observation a neutral heading.
  if(state==='unknown'&&type!=='view')label+=type==='patch'?' · применение не подтверждено':' · результат неизвестен';
  if(state==='pending')label=type==='permission'?running:label+(s.outcome==='queued'?' · в очереди':' · жду подтверждения');
  if(type==='integration'&&['Edge','Figma','Chrome','Safari','GitHub','Gmail','Slack','Notion','Excel','Outlook','Drive','Calendar'].includes(s.appName)){
    label=state==='running'?'Работаю в '+s.appName:state==='done'?'Работал в '+s.appName:label+' · '+s.appName;
  }
  return {icon,label,state,family:state==='done'&&group?type:''};
}
function localActivity(family){
  return ['read','list','search','shell','edit','write','add','remove'].includes(family);
}
function groupView(steps,live){
  const first=actionView(steps[0],live);
  if(localActivity(first.family)){
    const types=new Set(steps.map(s=>actionView(s,live).family));
    if(types.size>1){
      // No unique-file counts or object names can be inferred from this
      // projection. Use a short list of observed kinds in encounter order.
      const parts=[];
      const studied=['read','list','search'].some(type=>types.has(type));
      const edited=['edit','add','remove','write'].some(type=>types.has(type));
      if(studied||edited)parts.push(studied&&edited?'Изучал и редактировал файлы':studied?'Изучал файлы':'Редактировал файлы');
      const commands=steps.filter(s=>actionView(s,live).family==='shell').length;
      if(commands)parts.push(commands===1?'выполнил команду':'выполнил '+actionCount(commands,'команду','команды','команд'));
      return {icon:edited?'pencil':'book',label:parts.join(' и ')};
    }
  }
  const count=actionPhrases[first.family]?.[4];
  return {icon:first.icon,label:count&&steps.length>1?count(steps.length):first.label};
}
// END ACTION PHRASES
