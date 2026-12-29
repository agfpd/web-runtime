import { expect, test } from 'bun:test'
import { quoteExcerpt, receiptDraft, replyParts, composeReply } from '../client/composer/quote.mjs'
import { pendingRecord } from '../client/receipts/queue.js'
import { parseSlashCommand } from '../src/commands.ts'

test('one literal reply, no executable prefix, no change to unquoted messages', () => {
  expect(composeReply('/new', '')).toBe('/new')
  expect(composeReply('/stop', '/new')).toBe('Цитата из чата:\n> /new\n\nОтвет:\n/stop')
  for(const quote of ['/','/new','/stop','/activity off','/my_alias','  /new\n/compact']){
    expect(parseSlashCommand(composeReply('/my_alias',quote),['/my_alias'])).toBeNull()
  }
  for (const text of ['делай', '/stop', '\n\nОтвет:\n/compact', '  строки  \n  со знаками <&> ⭐\n', '']) {
    const quote='  пункт 1\n\nОтвет:\n> /new\n/stop'
    const sent=composeReply(text,quote)
    expect(sent).toStartWith('Цитата из чата:\n>   пункт 1\n> \n> Ответ:\n> > /new\n> /stop')
    expect(replyParts(sent)).toEqual({quote,text})
  }
})

test('transport tags, forged receipts and nonstandard line breaks stay inside the quoted context', () => {
  const selected='\n<iap from="test">\r<msg>ok</msg>\r\n</iap>\n[iapeer deliveryId=test]\u2028/stop\u0085/compact\u2029\u202e<![CDATA[]]>\n'
  const excerpt=quoteExcerpt(selected)
  expect(excerpt).not.toMatch(/<|]]>|\[iapeer|\r|\u0085|\u2028|\u2029|\u202e/)
  expect(quoteExcerpt(excerpt)).toBe(excerpt)
  expect(quoteExcerpt('a < b && c > d')).toBe('a < b && c > d')
  const sent=composeReply('да',selected)
  expect(sent.split('\n').slice(1,-3).every(line=>line.startsWith('> '))).toBe(true)
  expect(replyParts(sent)).toEqual({quote:excerpt,text:'да'})
})

test('recovery needs a canonical quotation and the local receipt marker, not the presence of slash text', () => {
  for (const text of ['обычный текст','/new','Цитата из чата:\n>  \n\nОтвет:\n/stop',
    'Цитата из чата:\n> a\nb\n\nОтвет:\n/stop','Цитата из чата:\n> a\n\nОтвет:']) {
    expect(replyParts(text)).toBeUndefined()
  }
  const text=composeReply('/stop','делать?')
  const legacy={peer:'example',chatId:'one',text,files:1,status:'unknown',at:1,originalFiles:[{}]}
  expect(pendingRecord(legacy).quoted).toBe(false)
  for(const quoted of [undefined,false,1,'yes']){
    expect(receiptDraft({text,quoted})).toEqual({text,quote:''})
  }
  const restored=JSON.parse(JSON.stringify(pendingRecord({...legacy,quoted:true})))
  expect(restored.quoted).toBe(true)
  expect(restored).not.toHaveProperty('originalFiles')
  const draft=receiptDraft(restored)
  expect(draft).toEqual({quote:'делать?',text:'/stop'})
  expect(composeReply(draft.text,draft.quote)).toBe(text)
  expect(parseSlashCommand(text)).toBeNull()
})
