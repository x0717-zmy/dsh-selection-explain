// Offline simulation: run index.js apply() and its handler against a fake ctx.
// Verifies route shape, streaming assembly, route fallback, language selection,
// failure branches, and that a remount never breaks the route.
//
//   node test/host.test.mjs
import { pathToFileURL } from 'node:url'

const HOST = pathToFileURL(new URL('../index.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href
const { apply, inject, name } = await import(HOST)

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${detail}`}`)
}

/**
 * Fake ctx shaped like the real one: `ctx.effect` runs the callback now and
 * returns a disposer; the fetch registry refuses a duplicate path, exactly
 * like Connection's does.
 */
function makeCtx({ selection, stream } = {}) {
  const routes = []
  const effects = []
  const calls = []
  const ctx = {
    effect(callback) {
      const dispose = callback()
      effects.push(dispose)
      return () => dispose?.()
    },
    get(key) {
      if (key === 'agentDefaultModel') {
        return selection === null ? undefined : { currentSelection: () => selection ?? { provider: 'deepseek-account', model: 'deepseek-flash' } }
      }
      return undefined
    },
    llm: {
      async *stream(options) {
        calls.push(options)
        for (const chunk of stream(options)) yield chunk
      },
    },
    connection: {
      fetch: {
        register(route) {
          if (routes.some((existing) => existing.path === route.path)) {
            throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
          }
          routes.push(route)
          return () => {
            const at = routes.indexOf(route)
            if (at !== -1) routes.splice(at, 1)
          }
        },
      },
    },
  }
  return { ctx, routes, effects, calls }
}

/** Normal stream: block-start / text-delta* / usage / finish. */
function stopStream() {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: 'It is ' },
    { type: 'text-delta', index: 0, text: 'the KV cache note.' },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: 8 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

/** A terminal failure chunk with no text. */
function errorStream(code, message) {
  return [{ type: 'finish', reason: { kind: 'error', failure: { code, message } } }]
}

async function call(route, payload) {
  const response = await route.fetch(new Request('http://127.0.0.1:19387/api/explain', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  }))
  check(`HTTP ${String(response.status)}`, response.status === 200)
  return response.json()
}

console.log('1) registration')
const a = makeCtx({ stream: stopStream })
check('exports a name', typeof name === 'string' && name !== '', name)
check('inject covers llm and connection', Array.isArray(inject) && inject.includes('llm') && inject.includes('connection'), JSON.stringify(inject))
apply(a.ctx, {})
check('registered one route', a.routes.length === 1, String(a.routes.length))
const route = a.routes[0]
check('path is /api/explain', route.path === '/api/explain', String(route.path))
check('only POST', Array.isArray(route.methods) && route.methods.length === 1 && route.methods[0] === 'POST', JSON.stringify(route.methods))
check('buffered body', route.requestBody === 'buffered', String(route.requestBody))
check('fetch is a function', typeof route.fetch === 'function')

console.log('2) happy path')
const happy = await call(route, { text: 'KV cache effect', context: 'some context' })
check('ok is true', happy.ok === true, JSON.stringify(happy))
check('text assembled', happy.explanation === 'It is the KV cache note.', String(happy.explanation))
check('route echoed', happy.model?.provider === 'deepseek-account' && happy.model?.model === 'deepseek-flash', JSON.stringify(happy.model))
check('no fallback flag on first route', happy.fallback === undefined, JSON.stringify(happy.fallback))

console.log('3) model failure with no other route')
const b = makeCtx({ stream: () => errorStream('AUTH', 'bad api key') })
apply(b.ctx, {})
const failed = await call(b.routes[0], { text: 'x', context: '' })
check('ok is false', failed.ok === false, JSON.stringify(failed))
check('carries model message', String(failed.message).includes('bad api key'), String(failed.message))
check('names the route', String(failed.message).includes('deepseek-account'), String(failed.message))

console.log('4) no route at all')
const c = makeCtx({ selection: null, stream: stopStream })
apply(c.ctx, {})
const noRoute = await call(c.routes[0], { text: 'x', context: '' })
check('ok is false', noRoute.ok === false, JSON.stringify(noRoute))
check('tells how to configure', String(noRoute.message).includes('provider'), String(noRoute.message))

console.log('5) explicit route wins')
const d = makeCtx({ stream: stopStream })
apply(d.ctx, { provider: 'p', model: 'm' })
const explicit = await call(d.routes[0], { text: 'x', context: '' })
check('uses configured route', explicit.ok === true && explicit.model.provider === 'p' && explicit.model.model === 'm', JSON.stringify(explicit))
check('tried the configured route first', d.calls[0]?.provider === 'p', JSON.stringify(d.calls.map((entry) => entry.provider)))

console.log('6) empty and oversized selections')
const e = makeCtx({ stream: stopStream })
apply(e.ctx, {})
const empty = await call(e.routes[0], { text: '   ', context: '' })
check('empty rejected', empty.ok === false && String(empty.code).includes('empty'), JSON.stringify(empty))
const tooLong = await call(e.routes[0], { text: 'x'.repeat(900), context: '' })
check('oversized rejected', tooLong.ok === false && String(tooLong.code).includes('too-long'), JSON.stringify(tooLong))

console.log('7) context clipping and request fields')
const f = makeCtx({ stream: stopStream })
apply(f.ctx, { maxContextChars: 12, language: 'zh' })
await call(f.routes[0], { text: 'term', context: 'y'.repeat(100) })
const sent = f.calls[0]
const framed = JSON.parse(sent.messages[0].content[0].text.slice(sent.messages[0].content[0].text.indexOf('{')))
check('context clipped to maxContextChars', framed.context.length === 12, String(framed.context.length))
check('selection passed verbatim', framed.selection === 'term', framed.selection)
check('maxTokens applied', sent.maxTokens === 800, String(sent.maxTokens))
check('system prompt present', typeof sent.system === 'string' && sent.system.includes('术语解释助手'))
check('signal forwarded', sent.signal instanceof AbortSignal)

console.log('8) route fallback when the first route is unusable')
const g = makeCtx({
  stream: (options) => (options.provider === 'openai' ? errorStream('NO_ADAPTER', 'no route for openai') : stopStream()),
})
apply(g.ctx, { provider: 'openai', model: 'gpt-x', routes: [{ provider: 'anthropic', model: 'claude-x' }] })
const fell = await call(g.routes[0], { text: 'x', context: '' })
check('ok is true', fell.ok === true, JSON.stringify(fell))
check('answered by the second route', fell.model?.provider === 'anthropic' && fell.model?.model === 'claude-x', JSON.stringify(fell.model))
check('fallback flagged', fell.fallback === true, JSON.stringify(fell.fallback))
check('tried routes in order', g.calls.map((entry) => entry.provider).join(',') === 'openai,anthropic', JSON.stringify(g.calls.map((entry) => entry.provider)))

console.log('9) every route failing reports all of them')
const h = makeCtx({ stream: () => errorStream('MISSING_CREDENTIAL', 'no key') })
apply(h.ctx, { provider: 'p1', model: 'm1', routes: [{ provider: 'p2', model: 'm2' }] })
const allBad = await call(h.routes[0], { text: 'x', context: '' })
check('ok is false', allBad.ok === false, JSON.stringify(allBad))
check('mentions p1', String(allBad.message).includes('p1/m1'), String(allBad.message))
check('mentions p2', String(allBad.message).includes('p2/m2'), String(allBad.message))
check('mentions the default route too', String(allBad.message).includes('deepseek-account'), String(allBad.message))

console.log('10) partial text survives a terminal error')
const i = makeCtx({
  stream: () => [
    { type: 'text-delta', index: 0, text: 'partial answer' },
    { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'slow down' } } },
  ],
})
apply(i.ctx, {})
const partial = await call(i.routes[0], { text: 'x', context: '' })
check('ok is true', partial.ok === true, JSON.stringify(partial))
check('keeps the partial text', String(partial.explanation).startsWith('partial answer'), String(partial.explanation))
check('appends the interruption note', String(partial.explanation).includes('incomplete'), String(partial.explanation))

console.log('11) language: default English, auto follows the context, zh opt-in')
const defaulted = makeCtx({ stream: stopStream })
apply(defaulted.ctx, {})
await call(defaulted.routes[0], { text: '幂等', context: '重试是幂等的：同一个请求重复执行结果一致。' })
check('default language is en even for a Chinese context', defaulted.calls[0].system.includes('term explainer'), defaulted.calls[0].system.slice(0, 40))
const zhCtx = makeCtx({ stream: stopStream })
apply(zhCtx.ctx, { language: 'auto' })
await call(zhCtx.routes[0], { text: '幂等', context: '重试是幂等的：同一个请求重复执行结果一致。' })
check('auto picks zh for a Chinese context', zhCtx.calls[0].system.includes('术语解释助手'), zhCtx.calls[0].system.slice(0, 40))
const enCtx = makeCtx({ stream: stopStream })
apply(enCtx.ctx, { language: 'auto' })
await call(enCtx.routes[0], { text: 'idempotent', context: 'Retrying is idempotent: the same request repeats without extra effect.' })
check('auto picks en for an English context', enCtx.calls[0].system.includes('term explainer'), enCtx.calls[0].system.slice(0, 40))
const forced = makeCtx({ stream: stopStream })
apply(forced.ctx, { language: 'zh' })
await call(forced.routes[0], { text: 'idempotent', context: 'Retrying is idempotent.' })
check('zh opt-in wins over an English context', forced.calls[0].system.includes('术语解释助手'), forced.calls[0].system.slice(0, 40))

console.log('11b) per-request language (the picker) beats the config')
const picker = makeCtx({ stream: stopStream })
apply(picker.ctx, { language: 'en' })
const pickedZh = await call(picker.routes[0], { text: 'idempotent', context: 'Retrying is idempotent.', language: 'zh' })
check('request language wins', picker.calls[0].system.includes('术语解释助手'), picker.calls[0].system.slice(0, 40))
check('response echoes the used language', pickedZh.language === 'zh', JSON.stringify(pickedZh.language))
await call(picker.routes[0], { text: 'idempotent', context: 'Retrying is idempotent.', language: 'klingon' })
check('unknown request language is ignored', picker.calls[1].system.includes('term explainer'), picker.calls[1].system.slice(0, 40))
const pickerAuto = makeCtx({ stream: stopStream })
apply(pickerAuto.ctx, { language: 'en' })
await call(pickerAuto.routes[0], { text: '幂等', context: '重试是幂等的。', language: 'auto' })
check('requested auto switches to context detection', pickerAuto.calls[0].system.includes('术语解释助手'), pickerAuto.calls[0].system.slice(0, 40))

console.log('12) malformed body')
const bad = await call(route, null)
check('null body rejected', bad.ok === false, JSON.stringify(bad))

console.log('13) remount is safe')
const j = makeCtx({ stream: stopStream })
apply(j.ctx, {})
check('one route after first apply', j.routes.length === 1, String(j.routes.length))
apply(j.ctx, {})
check('re-apply keeps exactly one route', j.routes.length === 1, String(j.routes.length))
j.effects.forEach((dispose) => dispose?.())
check('disposing every effect removes the route', j.routes.length === 0, String(j.routes.length))

console.log('')
console.log(failures === 0 ? 'ALL PASS' : `${String(failures)} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
