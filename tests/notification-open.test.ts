import { test, expect } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const origin = 'https://chat.invalid'
const route = 'c'.repeat(32)
const data = { route }
type Client = {
  url: string
  visibilityState?: string
  frameType?: string
  focus(): Promise<unknown>
  postMessage(message: unknown, ports: MessagePort[]): void
}

function worker(file: string, windows: Client[], opened?: Client) {
  const handlers: Record<string, (e: object) => void> = {}
  const urls: string[] = []
  const self = {
    location: { origin },
    addEventListener(name: string, fn: (e: object) => void) { handlers[name] = fn },
    clients: {
      matchAll: async () => windows,
      openWindow: async (url: string) => { urls.push(url); return opened },
    },
  }
  runInNewContext(readFileSync(new URL('../src/' + file, import.meta.url), 'utf8'), {
    self, URL, MessageChannel, clearTimeout, setTimeout: (fn: () => void) => setTimeout(fn, 10),
  })
  return async (fields: object = { data }) => {
    let job!: Promise<unknown>
    handlers.notificationclick({ notification: { ...fields, close() {} }, waitUntil(p: Promise<unknown>) { job = p } })
    expect(job).toBeDefined()
    await job
    return urls
  }
}

for (const [file, type] of [['gate-sw.js', 'gate-reply'], ['sw.txt', 'web-reply']]) {
  test(file + ': a rejected focus cannot race two windows for the same single-use reply', async () => {
    const messages: unknown[] = []
    const tab = {
      url: origin + '/', visibilityState: 'visible',
      async focus() { throw Error('focus refused') },
      postMessage(m: unknown, [port]: MessagePort[]) { messages.push(m); port.postMessage({ ok: true }); port.close() },
    }
    const opened = await worker(file, [tab])()
    expect(messages).toEqual([{ type, route }])
    expect(opened).toEqual([])
    tab.visibilityState = 'hidden'
    messages.length = 0
    expect(await worker(file, [tab])()).toEqual([origin + '/#reply=' + route])
    expect(messages).toEqual([])
  })

  test(file + ': lost ACK or late listener retries in place, including a cold launch at root', async () => {
    for (const cold of [false, true]) {
      const messages: unknown[] = []
      let focused = cold
      const tab = {
        url: origin + '/',
        async focus() { await Promise.resolve(); focused = true; return tab },
        postMessage(m: unknown, [port]: MessagePort[]) {
          messages.push(focused ? m : 'before focus')
          if (messages.length > 1) port.postMessage({ ok: true })
          port.close()
        },
      }
      const click = worker(file, cold ? [] : [tab], tab)
      expect(await click()).toEqual(cold ? [origin + '/#reply=' + route] : [])
      expect(messages).toEqual([{ type, route }, { type, route }])
    }
  })

  test(file + ': never send to frames or unrelated origins; prefer the foreground app', async () => {
    const hits: string[] = []
    const tab = (name: string, url: string, visibilityState = 'visible', frameType = 'top-level') => ({
      url, visibilityState, frameType,
      async focus() { hits.push('focus ' + name) },
      postMessage(_: unknown, [port]: MessagePort[]) { hits.push(name); port.postMessage({ ok: true }); port.close() },
    })
    const wrong = [tab('other', 'https://other.invalid/'), tab('frame', origin + '/', 'visible', 'nested'),
      tab('outside', origin + '/elsewhere')]
    const visible = tab('app', origin + '/')
    await worker(file, [...wrong, tab('asleep', origin + '/', 'hidden'), visible])()
    expect(hits).toEqual(['focus app', 'app'])
    hits.length = 0
    await worker(file, wrong, wrong[0])()
    expect(hits).toEqual([])
  })
}

test('Gate recovers only an exact opaque reply tag when notification data is absent', async () => {
  const click = worker('gate-sw.js', [])
  await click({ tag: 'reply-' + route })
  await click({ tag: 'reply-' + route + '/' })
  await click({ tag: 'reply-' + route, data: { route: 'other' } })
  await click({ tag: 'reply' })
  expect(await click({ tag: 'https://other.invalid/' })).toEqual([origin + '/#reply=' + route,
    origin + '/', origin + '/', origin + '/', origin + '/'])
})
