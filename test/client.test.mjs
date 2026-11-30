// Offline simulation: no browser. Only the Client half's registration contract.
// A fake window.__ModuleLoader__ captures the factory; a fake React and a fake
// ctx then run apply() so the slot, locale namespace, and copy are checked.
//
//   node test/client.test.mjs
import { pathToFileURL } from 'node:url'

let registered = null
globalThis.window = {
  __ModuleLoader__: {
    load(entry) {
      registered = entry
    },
  },
}

const CLIENT = pathToFileURL(new URL('../client.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')).href
await import(CLIENT)

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail === undefined ? '' : ` -> ${detail}`}`)
}

check('module registered', registered !== null)
check('module id equals package name', registered?.id === 'dsh-selection-explain', String(registered?.id))
check('factory is a function', typeof registered?.factory === 'function')

const fakeReact = {
  createElement: () => null,
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useRef: (value) => ({ current: value }),
  useCallback: (fn) => fn,
  Fragment: 'fragment',
}

const plugin = registered.factory((specifier) => {
  if (specifier === 'react') return fakeReact
  throw new Error(`unexpected require: ${specifier}`)
})

check('declares inject', Array.isArray(plugin?.inject), JSON.stringify(plugin?.inject))
check('declares slots and locale', plugin.inject.includes('slots') && plugin.inject.includes('locale'), JSON.stringify(plugin.inject))
check('exposes apply', typeof plugin?.apply === 'function')

const calls = { locale: [], inject: [], register: [] }
const ctx = {
  locale: {
    register(namespace, dictionaries) {
      calls.locale.push({ namespace, dictionaries })
      return () => {}
    },
  },
  slots: {
    inject(owner, callback) {
      calls.inject.push(owner)
      return callback()
    },
    register(options, component) {
      calls.register.push({ options, component })
      return () => {}
    },
  },
}

plugin.apply(ctx)

check('registers a locale namespace', calls.locale.length === 1 && calls.locale[0].namespace === 'explainSelection', JSON.stringify(calls.locale.map((entry) => entry.namespace)))
check('locale has zh and en', calls.locale[0]?.dictionaries?.zh !== undefined && calls.locale[0]?.dictionaries?.en !== undefined, JSON.stringify(Object.keys(calls.locale[0]?.dictionaries ?? {})))
check('button label is "explain" in both locales', calls.locale[0]?.dictionaries?.zh?.action === 'explain' && calls.locale[0]?.dictionaries?.en?.action === 'explain', `${String(calls.locale[0]?.dictionaries?.zh?.action)} / ${String(calls.locale[0]?.dictionaries?.en?.action)}`)
check('targets shell.overlay', calls.inject.length === 1 && calls.inject[0] === 'shell.overlay', JSON.stringify(calls.inject))
check('registration name', calls.register[0]?.options?.name === 'shell.overlay', JSON.stringify(calls.register[0]?.options))
check('registration id', calls.register[0]?.options?.id === 'explain-selection', String(calls.register[0]?.options?.id))
check('registration locale', calls.register[0]?.options?.locale === 'explainSelection', String(calls.register[0]?.options?.locale))
check('registers one component', typeof calls.register[0]?.component === 'function')

console.log('')
console.log(failures === 0 ? 'ALL PASS' : `${String(failures)} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
