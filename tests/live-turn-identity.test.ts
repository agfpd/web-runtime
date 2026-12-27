// ИДЕНТИЧНОСТЬ живого хода — регресс 17.07 («не в одном свертке все и дублируется»):
// доставка activity-событий — at-least-once (ринг движка реплеится на каждый
// (ре)коннект SSE, включая реплей УЖЕ ЗАВЕРШЁННОГО хода — ринг чистится только
// СЛЕДУЮЩИМ turn-start). Клиент без идентичности хода не отличал «тот же ход
// повторно» от «новый ход»: каждый вход владельца в чат в окне «ход кончился,
// следующий не начался» плодил полную копию — его ход стоял на экране ×3, куски
// вперемешку (тай-брейк сортировки по seq копий дробил блоки).
//
// Лечение — слоем идентичности, не реплей-политикой: сервер штампует turnId
// (= id durable-записи) в КАЖДОЕ событие, клиент сходится по id. Дубль
// непредставим по построению; реплей при этом ДОЛЕЧИВАЕТ пропущенный turn-end.
//
// Тест бьёт по handleActivity — тому самому месту, где принимается решение
// «новый объект или тот же» (замер после оседания зелен по построению).

import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'

const html = readFileSync(join(import.meta.dir, '..', 'src', 'client.html'), 'utf8')
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]).join('\n')

function extract(name: string): string {
  const start = script.indexOf(`function ${name}(`)
  if (start < 0) throw new Error(`${name} not found in client.html`)
  let depth = 0
  for (let i = script.indexOf('{', start); i < script.length; i++) {
    if (script[i] === '{') depth++
    else if (script[i] === '}') {
      depth--
      if (depth === 0) return script.slice(start, i + 1)
    }
  }
  throw new Error(`unbalanced ${name}`)
}

type Harness = {
  state: { turns: Record<string, any[]>; pending: any[]; messages: any[]; selected: null }
  handleActivity: (e: any) => void
}

/** Свежий клиент: state + handleActivity с зависимостями, DOM-функции — заглушки
 *  (patchTurn/renderLog трогают #log; решение о вставке принимается ДО них). */
function freshClient(locked = false): Harness {
  const harness = [
    'const state = { turns: {}, pending: [], messages: [], selected: null };',
    'let turnSeq = 0; const disclosures = new Map();',
    'const queueTurnPaint = () => {}; const renderLog = () => {};',
    'const gateLocked = () => locked;',
    extract('turnsFor'),
    extract('liveTurn'),
    extract('maxMsgIdFor'),
    extract('turnAnchorFrom'),
    extract('activeAttempt'),
    extract('turnById'),
    extract('handleActivity'),
    'return { state, handleActivity }',
  ].join('\n')
  return new Function('locked', harness)(locked) as Harness
}

const T0 = Date.parse('2026-07-17T15:30:52.706Z')
const iso = (ms: number) => new Date(ms).toISOString()
const ID = 'boris:' + T0

test('only the paint waits for a frame; suspension and rebind cannot resurrect stale work',()=>{
  const frames=new Map<number,()=>void>(), paints:string[]=[]
  let id=0
  const raf=(f:()=>void)=>{frames.set(++id,f);return id}
  const tick=()=>{for(const [n,f] of [...frames]){frames.delete(n);f()}}
  const source=['handleActivity','turnsFor','turnById','queueTurnPaint','armTurnPaint','pauseTurnPaint','cancelTurnPaint']
    .map(extract).join('\n')
  const c=new Function('requestAnimationFrame','cancelAnimationFrame','patchTurn',`
    let dirtyTurn=null,turnFrame=null,receiptScope='one',locked=false;
    const t={peer:'boris',key:'id',steps:[],live:true,lastSeq:1,byCall:{}};
    const state={selected:'boris',turns:{boris:[t]}},gateLocked=()=>locked;
    ${source}
    return {state,t,emit:(kind,seq)=>handleActivity({kind,seq,peer:'boris',turnId:'id',tool:'Read',tokens:88}),
      lock:x=>locked=x,replace:()=>receiptScope='two',pauseTurnPaint,armTurnPaint,cancelTurnPaint};
  `)(raf,(n:number)=>frames.delete(n),(_:unknown,kind:string)=>paints.push(kind||'all'))
  c.emit('thinking',2)
  expect([c.t.lastSeq,frames.size]).toEqual([2,0])
  c.emit('tokens',3);c.emit('tool',4);c.emit('tool',4);c.emit('tokens',5)
  expect([c.t.lastSeq,c.t.tokens,c.t.steps.length,frames.size,paints.length]).toEqual([5,88,1,1,0])
  c.lock(true);c.pauseTurnPaint();tick()
  expect(paints).toEqual([])
  c.lock(false);c.armTurnPaint();tick()
  c.emit('tokens',6);tick()
  expect(paints).toEqual(['all','tokens'])
  c.emit('tool',7);c.cancelTurnPaint();tick()
  c.emit('tool',8);c.state.selected='elsewhere';tick()
  c.state.selected='boris'
  c.emit('tool',9);c.replace();tick()
  c.emit('tool',10);c.state.turns.boris=[{...c.t}];tick()
  expect(paints).toEqual(['all','tokens'])
})

let seq = 0
const start = (turnId: string, atMs: number) =>
  ({ kind: 'turn-start', peer: 'boris', ts: iso(atMs), seq: ++seq, turnId, runtime: 'claude', afterId: 186 })
const tool = (turnId: string, name: string, atMs: number) =>
  ({ kind: 'tool', peer: 'boris', ts: iso(atMs), seq: ++seq, turnId, at: atMs, tool: name })
const end = (turnId: string, atMs: number) =>
  ({ kind: 'turn-end', peer: 'boris', ts: iso(atMs), seq: ++seq, turnId, durationMs: atMs - T0, tokens: 173000, steps: 1 })

test('late activity cannot reveal a new turn during local reading', () => {
  const c = freshClient(true)
  c.handleActivity(start(ID, T0))
  c.handleActivity(tool(ID, 'Edit', T0 + 1000))
  expect(c.state.turns).toEqual({})
})

describe('идентичность хода: реплей не плодит копий', () => {
  test('first attach after rebind uses the server turn epoch, never a future or foreign ID',()=>{
    const current=T0+5000
    for(const id of [ID,'someone:'+T0,'boris:'+(current+1),'boris:short']){
      const c=freshClient()
      const e=start(id,current)
      c.handleActivity(e)
      const t=c.state.turns.boris[0]
      expect(t.startedAt).toBe(id===ID?T0:current)
      expect(t.startTime).toBe(e.ts)
      c.handleActivity(e)
      expect(c.state.turns.boris[0]).toBe(t)
    }
  })

  test('СЦЕНА ВЛАДЕЛЬЦА 18:34: три реплея завершённого хода → ОДИН ход в ленте', () => {
    const c = freshClient()
    const ring = [start(ID, T0), tool(ID, 'Edit', T0 + 1000), end(ID, T0 + 128526)]
    for (const e of ring) c.handleActivity(e) // живой стрим
    for (const e of ring) c.handleActivity(e) // вход в чат №2 — реплей ринга
    for (const e of ring) c.handleActivity(e) // вход №3
    const turns = c.state.turns.boris
    expect(turns.length).toBe(1) // ×3 владельца = 3 объекта; теперь непредставимо
    expect(turns[0].steps.length).toBe(1) // и шаги не задваиваются внутри
    expect(turns[0].live).toBe(false)
    expect(turns[0].openBlocks?.size??0).toBe(0) // запечатан и свёрнут
  })

  test('реплей ДОЛЕЧИВАЕТ пропущенный turn-end (разрыв SSE), не дублируя шагов', () => {
    const c = freshClient()
    c.handleActivity(start(ID, T0))
    c.handleActivity(tool(ID, 'Edit', T0 + 1000))
    // соединение упало, turn-end пропущен; реконнект реплеит ринг целиком
    c.handleActivity(start(ID, T0))
    c.handleActivity(tool(ID, 'Edit', T0 + 1000))
    c.handleActivity(end(ID, T0 + 5000))
    const turns = c.state.turns.boris
    expect(turns.length).toBe(1)
    expect(turns[0].steps.length).toBe(1)
    expect(turns[0].live).toBe(false) // конец дошёл со второй попытки
  })

  test('rebind: повторный turn-start ТОГО ЖЕ хода пересобирает НА МЕСТЕ', () => {
    const c = freshClient()
    c.handleActivity(start(ID, T0))
    c.handleActivity(tool(ID, 'Read', T0 + 500))
    c.handleActivity(start(ID, T0 + 2000)) // rebind: движок перепривязался к живому файлу
    c.handleActivity(tool(ID, 'Bash', T0 + 2500))
    const turns = c.state.turns.boris
    expect(turns.length).toBe(1)
    expect(turns[0].steps.map((s: any) => s.tool)).toEqual(['Bash']) // пересборка с нуля
    expect(turns[0].startedAt).toBe(T0) // начало хода — истинное, прежнее
    expect(turns[0].live).toBe(true)
  })

  test('ход с НОВЫМ id запечатывает зависший живой, а не замещает его', () => {
    const c = freshClient()
    c.handleActivity(start(ID, T0))
    c.handleActivity(tool(ID, 'Read', T0 + 500))
    // сервер рестартовал посреди хода → новый ход под новым id, конца ID не будет
    const ID2 = 'boris:' + (T0 + 60_000)
    c.handleActivity(start(ID2, T0 + 60_000))
    const turns = c.state.turns.boris
    expect(turns.length).toBe(2)
    expect(turns[0].live).toBe(false) // запечатан, шаги целы — не потеряны
    expect(turns[0].steps.length).toBe(1)
    expect(turns[1].live).toBe(true)
    expect(turns[1].key).toBe(ID2)
  })

  test('события без своего turn-start синтезируют ход С ТЕМ ЖЕ id (реплей сходится)', () => {
    const c = freshClient()
    // подключились посреди хода, ринг усечён потолком — turn-start не дошёл
    c.handleActivity(tool(ID, 'Bash', T0 + 1000))
    expect(c.state.turns.boris.length).toBe(1)
    expect(c.state.turns.boris[0].key).toBe(ID)
    // реконнект: реплей с полным рингом сходится в тот же объект
    c.handleActivity(start(ID, T0))
    c.handleActivity(tool(ID, 'Bash', T0 + 1000))
    expect(c.state.turns.boris.length).toBe(1)
  })

  test('ЛОВИТ дубль: сцена различима — реплей БЕЗ id даёт копию, с id — нет', () => {
    // Дифференциация теста (урок 5: тест обязан уметь падать): те же события без
    // turnId идут легаси-путём и после запечатывания честно плодят второй объект —
    // ровно прежний дефект. Значит, зелень тестов выше — заслуга id, не совпадение.
    const c = freshClient()
    const noId = (e: any) => { const { turnId, ...rest } = e; return rest }
    const ring = [start(ID, T0), tool(ID, 'Edit', T0 + 1000), end(ID, T0 + 5000)]
    for (const e of ring) c.handleActivity(noId(e))
    for (const e of ring) c.handleActivity(noId(e))
    expect(c.state.turns.boris.length).toBe(2) // легаси-путь: копия появилась
  })
})

test('a late same-time durable turn stays last without owning the live stream', () => {
  const c=freshClient()
  c.handleActivity(start(ID,T0))
  const rows=c.state.turns.boris!
  const sealed={key:'earlier',live:false,steps:[],startedAt:T0}
  rows.push(sealed)
  c.handleActivity({...tool(ID,'Read',T0),turnId:undefined})
  expect(rows[0].steps[0].tool).toBe('Read')
  c.handleActivity({...start(ID,T0),turnId:undefined})
  c.handleActivity(tool(ID,'Shell',T0+1))
  c.handleActivity(tool('earlier','Forbidden',T0+1))
  expect(rows.map(t=>t.key)).toEqual([ID,'earlier'])
  expect(rows[0].steps.map((s:any)=>s.tool)).toEqual(['Shell'])
  expect(sealed.steps).toEqual([])
  c.handleActivity({...end(ID,T0+2),turnId:undefined})
  expect(rows[0].live).toBe(false)
})

test('same watcher replay preserves live card identity, including a replayed suffix',()=>{
  const c=freshClient()
  const ring=[start(ID,T0),tool(ID,'Read',T0+500)]
  for(const e of ring)c.handleActivity(e)
  const current=c.state.turns.boris[0]
  const card=current.steps[0]
  for(const e of [...ring,ring[1]])c.handleActivity(e!)
  expect(c.state.turns.boris[0]).toBe(current)
  expect(current.steps).toHaveLength(1)
  expect(current.steps[0]).toBe(card)
  c.handleActivity(tool(ID,'Edit',T0+800))
  expect(current.steps).toHaveLength(2)
})
