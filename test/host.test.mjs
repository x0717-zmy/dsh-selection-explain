// Offline simulation: run index.js apply() and its handler against a fake ctx.
// Verifies route shape, streaming text assembly, failure branches, and that a
// remount (dispose then apply again) never breaks the route.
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
  return { ctx, routes, effects }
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

console.log('3) model failure')
const b = makeCtx({ stream: () => [{ type: 'finish', reason: { kind: 'error', failure: { code: 'AUTH', message: 'bad api key' } } }] })
apply(b.ctx, {})
const failed = await call(b.routes[0], { text: 'x', context: '' })
check('ok is false', failed.ok === false, JSON.stringify(failed))
check('carries model message', String(failed.message).includes('bad api key'), String(failed.message))
check('carries error code', String(failed.code).includes('AUTH'), String(failed.code))

console.log('4) no default model')
const c = makeCtx({ selection: null, stream: stopStream })
apply(c.ctx, {})
const noRoute = await call(c.routes[0], { text: 'x', context: '' })
check('ok is false', noRoute.ok === false, JSON.stringify(noRoute))
check('tells how to configure', String(noRoute.message).includes('provider'), String(noRoute.message))

console.log('5) explicit route wins')
const d = makeCtx({ selection: null, stream: stopStream })
apply(d.ctx, { provider: 'p', model: 'm' })
const explicit = await call(d.routes[0], { text: 'x', context: '' })
check('uses configured route', explicit.ok === true && explicit.model.provider === 'p' && explicit.model.model === 'm', JSON.stringify(explicit))

console.log('6) empty and oversized selections')
const e = makeCtx({ stream: stopStream })
apply(e.ctx, {})
const empty = await call(e.routes[0], { text: '   ', context: '' })
check('empty rejected', empty.ok === false && String(empty.code).includes('empty'), JSON.stringify(empty))
const tooLong = await call(e.routes[0], { text: 'x'.repeat(900), context: '' })
check('oversized rejected', tooLong.ok === false && String(tooLong.code).includes('too-long'), JSON.stringify(tooLong))

console.log('7) context clipping and request fields')
const f = makeCtx({
  stream: (options) => {
    const sent = options.messages[0].content[0].text
    const framed = JSON.parse(sent.slice(sent.indexOf('{')))
    check('context clipped to maxContextChars', framed.context.length === 12, String(framed.context.length))
    check('selection passed verbatim', framed.selection === 'term', framed.selection)
    check('maxTokens applied', options.maxTokens === 800, String(options.maxTokens))
    check('system prompt present', typeof options.system === 'string' && options.system.length > 0)
    check('provider/model present', options.provider === 'deepseek-account' && options.model === 'deepseek-flash')
    return stopStream()
  },
})
apply(f.ctx, { maxContextChars: 12 })
await call(f.routes[0], { text: 'term', context: 'y'.repeat(100) })

console.log('8) malformed body')
const bad = await call(route, null)
check('null body rejected', bad.ok === false, JSON.stringify(bad))

console.log('9) remount is safe')
const g = makeCtx({ stream: stopStream })
apply(g.ctx, {})
check('one route after first apply', g.routes.length === 1, String(g.routes.length))
apply(g.ctx, {})
check('re-apply keeps exactly one route', g.routes.length === 1, String(g.routes.length))
g.effects.forEach((dispose) => dispose?.())
check('disposing every effect removes the route', g.routes.length === 0, String(g.routes.length))

console.log('')
console.log(failures === 0 ? 'ALL PASS' : `${String(failures)} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
