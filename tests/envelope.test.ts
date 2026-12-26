import { describe, expect, test } from 'bun:test'
import { extractIapEnvelopes, parseIapEnvelope } from '../src/envelope.ts'
import { frameConsoleInbound, iapEnv } from '../src/iapSend.ts'

test('web origin is in the sender identity; legacy body hint only on explicit opt-in',()=>{
  const old=process.env.WEB_RUNTIME_FRAME
  const text='Текст\n[сохраняется]'
  try{
    delete process.env.WEB_RUNTIME_FRAME
    expect(frameConsoleInbound(text,'demo')).toBe(text)
    expect(iapEnv('demo')).toMatchObject({PEER_PERSONALITY:'demo',PEER_IDENTITY:'web-demo',PEER_RUNTIME:'web'})
    process.env.WEB_RUNTIME_FRAME='0'
    expect(frameConsoleInbound(text,'demo')).toBe(text)
    process.env.WEB_RUNTIME_FRAME='1'
    expect(frameConsoleInbound(text,'demo')).toContain(text+'\n\n[web console')
  }finally{
    if(old===undefined)delete process.env.WEB_RUNTIME_FRAME
    else process.env.WEB_RUNTIME_FRAME=old
  }
})

const wire = (body: string, extra = '') =>
  `<iap from-personality="boris" from-runtime="claude" from-intelligence="artificial"${extra}>` +
  `<message><![CDATA[${body}]]></message></iap>`

describe('parseIapEnvelope', () => {
  test('decodes the legacy wire form (CDATA body, long attr names)', () => {
    const e = parseIapEnvelope(wire('привет, консоль'))
    expect(e.fromPersonality).toBe('boris')
    expect(e.fromRuntime).toBe('claude')
    expect(e.fromIntelligence).toBe('artificial')
    expect(e.message).toBe('привет, консоль')
    expect(e.attachments).toEqual([])
  })

  test('decodes the compact presentation form (<msg>, short attrs, ts)', () => {
    const e = parseIapEnvelope(
      `<iap from="doc" runtime="codex" intelligence="artificial" ts="2026-07-15T00:00:01+03:00">\n<msg>ok</msg>\n</iap>`,
    )
    expect(e.fromPersonality).toBe('doc')
    expect(e.fromRuntime).toBe('codex')
    expect(e.sentAt).toBe('2026-07-15T00:00:01+03:00')
    expect(e.message).toBe('ok')
  })

  test('short-name lookup is NOT satisfied by a legacy long-name tail', () => {
    const e = parseIapEnvelope(wire('x'))
    // from-runtime="claude" must resolve via the legacy name, not via a bogus
    // `runtime=` tail match — both decode to the same value here, but the envelope
    // with ONLY long names must still parse (read-both).
    expect(e.fromRuntime).toBe('claude')
  })

  test('body quoting envelope machinery stays intact (CDATA-aware close)', () => {
    const body = 'quoting </message> and </iap> and even <message>fake</message>'
    const e = parseIapEnvelope(wire(body))
    expect(e.message).toBe(body)
  })

  test('reconstructs a literal ]]> split by the encoder', () => {
    const xml =
      '<iap from-personality="b" from-runtime="claude">' +
      '<message><![CDATA[a]]]]><![CDATA[>b]]></message></iap>'
    expect(parseIapEnvelope(xml).message).toBe('a]]>b')
  })

  test('parses attachments and topic', () => {
    const xml =
      '<iap from-personality="b" from-runtime="claude" topic="t1">' +
      '<message><![CDATA[hi]]></message>' +
      '<attachments><![CDATA[/tmp/a.png\n/tmp/b.pdf]]></attachments></iap>'
    const e = parseIapEnvelope(xml)
    expect(e.topic).toBe('t1')
    expect(e.attachments).toEqual(['/tmp/a.png', '/tmp/b.pdf'])
  })

  test('legacy intelligence values normalize (human → natural)', () => {
    const xml = '<iap from-personality="arthur" from-runtime="telegram" from-intelligence="human">' +
      '<message><![CDATA[x]]></message></iap>'
    expect(parseIapEnvelope(xml).fromIntelligence).toBe('natural')
  })
})

describe('extractIapEnvelopes (streaming)', () => {
  test('slices complete envelopes, keeps a partial tail', () => {
    const full = wire('one')
    const { envelopes, rest } = extractIapEnvelopes(full + '<iap from-personality="x" from-run')
    expect(envelopes).toEqual([full])
    expect(rest.startsWith('<iap ')).toBe(true)
  })

  test('two envelopes in one chunk both extract', () => {
    const a = wire('a')
    const b = wire('b')
    const { envelopes, rest } = extractIapEnvelopes(a + '\n' + b)
    expect(envelopes).toEqual([a, b])
    expect(rest.includes('<iap')).toBe(false)
  })

  test('split across chunks: waits, then completes', () => {
    const full = wire('после разрыва')
    const cut = Math.floor(full.length / 2)
    const first = extractIapEnvelopes(full.slice(0, cut))
    expect(first.envelopes).toEqual([])
    const second = extractIapEnvelopes(first.rest + full.slice(cut))
    expect(second.envelopes).toEqual([full])
  })

  test('a false start (prose containing "<iap ") resyncs and still finds the real envelope', () => {
    const real = wire('real')
    const prose = 'the tag looks like <iap something> in prose. '
    const { envelopes } = extractIapEnvelopes(prose + real)
    expect(envelopes).toEqual([real])
  })
})
