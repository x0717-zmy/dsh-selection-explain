/**
 * 划词解释 — Client 半。
 *
 * 挂在 `shell.overlay`（layout 提供的框架级浮层，z-index 在全部面板之上）。
 * 组件只做三件事：盯着选区、在选区旁画一个「解释」按钮、把结果放进一个小面板。
 * 不写 DOM、不改别人的元素，一切都在自己的根节点里。
 */
window.__ModuleLoader__.load({
  id: 'dsh-selection-explain',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useRef, useCallback } = React

    /** 本组件的 locale 命名空间。 */
    const LOCALE = 'explainSelection'
    /** 超过这个长度的选区不弹按钮：那不是「名词」，是一整段话。 */
    const MAX_SELECTION = 600
    /** 浮动按钮尺寸，用于把按钮夹在视口里。 */
    const PILL = { width: 68, height: 30 }
    /** 面板宽度上限。 */
    const PANEL_WIDTH = 340
    /** 记住面板上选过的答案语言。 */
    const LANG_KEY = 'dsh-selection-explain:language'
    /** 面板上的语言选项：auto = 不覆盖，交给插件配置。 */
    const LANGS = [
      { id: 'auto', label: 'Auto' },
      { id: 'en', label: 'EN' },
      { id: 'zh', label: '中文' },
    ]

    /** 读上次选的语言；存储不可用时回落 auto。 */
    function readStoredLanguage() {
      try {
        const stored = window.localStorage?.getItem(LANG_KEY)
        if (stored === 'en' || stored === 'zh' || stored === 'auto') return stored
      } catch (_error) {
        // 隐私模式等场景下 localStorage 会抛错，忽略。
      }
      return 'auto'
    }

    /** 记住语言选择（失败不影响使用）。 */
    function storeLanguage(value) {
      try {
        window.localStorage?.setItem(LANG_KEY, value)
      } catch (_error) {
        // 同上，忽略。
      }
    }

    const TEXT = {
      en: {
        action: 'explain',
        title: 'Explain selection',
        loading: 'Thinking…',
        failed: 'Could not explain this',
        retry: 'Retry',
        copy: 'Copy',
        copied: 'Copied',
        close: 'Close',
        fallback: 'fallback',
      },
      zh: {
        // 界面文案一律英文（按钮就是要显示 explain），所以 zh 与 en 相同；
        // 答案用哪种语言由 Host 的 `language` 配置决定，和这里无关。
        action: 'explain',
        title: 'Explain selection',
        loading: 'Thinking…',
        failed: 'Could not explain this',
        retry: 'Retry',
        copy: 'Copy',
        copied: 'Copied',
        close: 'Close',
        fallback: 'fallback',
      },
    }

    /**
     * 取一个翻译函数：优先用 locale 服务，取不到就回落到内置文案。
     * @param t - 插槽渲染器在注册了 locale 时传入的翻译函数。
     * @param key - 文案键。
     */
    function tr(t, key) {
      try {
        const translated = t?.(key)
        if (typeof translated === 'string' && translated !== '') return translated
      } catch (_error) {
        // locale 未就绪时忽略，继续用回落文案。
      }
      const table = TEXT.zh
      return table[key] ?? key
    }

    /** 元素或文本节点所在的元素。 */
    function elementOf(node) {
      if (node === null || node === undefined) return null
      return node.nodeType === 1 ? node : node.parentElement ?? null
    }

    /** 选区是否落在输入框里（那样不该弹按钮）。 */
    function isEditable(node) {
      const element = elementOf(node)
      if (element === null) return false
      try {
        return element.closest(
          'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="textbox"], [role="searchbox"]',
        ) !== null
      } catch (_error) {
        return false
      }
    }

    /**
     * 取选区所在容器的文字，作为解释用的上下文。
     * 从选区起点往上走几层，取第一个「够长」的容器，这样上下文是一段话而不是整篇回答。
     * @param node - 选区起点所在节点。
     * @param selection - 选中的文字本身（兜底上下文）。
     */
    function contextOf(node, selection) {
      let element = elementOf(node)
      let best = ''
      for (let depth = 0; element !== null && depth < 10; depth += 1) {
        const text = typeof element.innerText === 'string' ? element.innerText.trim() : ''
        if (text.length >= 400) {
          best = text
          break
        }
        if (text.length > best.length) best = text
        element = element.parentElement
      }
      if (best === '') best = selection
      return best.length > 8000 ? best.slice(0, 8000) : best
    }

    /**
     * 读当前选区，产出「可以解释的目标」。
     * @param root - 本组件的根节点；落在它里面的选区不算（那是用户在选面板里的字）。
     * @returns `{ text, rect, context }`，或 `null`。
     */
    function readSelection(root) {
      const selection = window.getSelection()
      if (selection === null || selection === undefined) return null
      if (selection.rangeCount === 0 || selection.isCollapsed) return null
      const text = selection.toString().replace(/\s+/g, ' ').trim()
      if (text === '' || text.length > MAX_SELECTION) return null
      const range = selection.getRangeAt(0)
      const start = range.startContainer
      if (start === null || start === undefined) return null
      if (!document.contains(start)) return null
      if (root !== null && root.contains(start)) return null
      if (isEditable(start)) return null
      const box = range.getBoundingClientRect()
      if (box === undefined || (box.width === 0 && box.height === 0)) return null
      return {
        text,
        context: contextOf(start, text),
        rect: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
      }
    }

    /** 把数值夹进区间。 */
    function clamp(value, min, max) {
      if (max < min) return min
      return Math.min(Math.max(value, min), max)
    }

    /**
     * 由选区矩形算出「解释」按钮的位置：贴着选区下方，出界就翻到上方。
     * @param rect - 视口坐标的选区矩形。
     */
    function pillPlacement(rect) {
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const left = clamp(rect.left, 8, viewportWidth - PILL.width - 8)
      let top = rect.bottom + 8
      if (top + PILL.height > viewportHeight - 8) top = Math.max(8, rect.top - PILL.height - 8)
      return { left, top }
    }

    /**
     * 由选区矩形算出面板位置：优先放在选区右下方，空间不够就往上、往左让。
     * @param rect - 视口坐标的选区矩形。
     */
    function panelPlacement(rect) {
      const viewportWidth = window.innerWidth
      const viewportHeight = window.innerHeight
      const width = Math.min(PANEL_WIDTH, viewportWidth - 24)
      const left = clamp(rect.left, 8, viewportWidth - width - 8)
      const roomBelow = viewportHeight - rect.bottom - 16
      const roomAbove = rect.top - 16
      const top = roomBelow >= 220 || roomBelow >= roomAbove
        ? Math.min(rect.bottom + 10, Math.max(8, viewportHeight - 120))
        : Math.max(8, rect.top - 220 - 10)
      return { left, top, width }
    }

    /**
     * 把 RPC 失败分支翻成一行能看的话。
     * @param error - `{ code, message }` 或任意值。
     */
    function describeFailure(error) {
      if (error !== null && typeof error === 'object' && typeof error.message === 'string' && error.message !== '') {
        return error.message
      }
      return error === undefined || error === null ? '' : String(error)
    }

    /** 面板样式：只引用主题 token，深浅色都跟着走。 */
    const CSS = `
.dshxsel-root{display:contents}
.dshxsel-pill{position:fixed;z-index:30;pointer-events:auto;box-sizing:border-box;display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 11px;border-radius:8px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-button-floating-fill);color:var(--dsw-alias-label-primary);font:500 12px/1 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;letter-spacing:.01em;box-shadow:0 6px 18px rgba(0,0,0,.18);cursor:pointer;user-select:none;-webkit-user-select:none}
.dshxsel-pill:hover{background:var(--dsw-alias-button-floating-hover)}
.dshxsel-pill:active{transform:translateY(1px)}
.dshxsel-panel{position:fixed;z-index:30;pointer-events:auto;box-sizing:border-box;display:flex;flex-direction:column;max-height:min(62vh,420px);border-radius:12px;border:.5px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);box-shadow:0 18px 46px rgba(0,0,0,.26);color:var(--dsw-alias-label-primary);font:13px/1.62 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;overflow:hidden}
.dshxsel-head{display:flex;align-items:center;gap:8px;padding:9px 11px;border-bottom:.5px solid var(--dsw-alias-border-l2)}
.dshxsel-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px;font-weight:600;color:var(--dsw-alias-label-secondary)}
.dshxsel-langs{display:inline-flex;flex:none;border:.5px solid var(--dsw-alias-border-l2);border-radius:7px;overflow:hidden}
.dshxsel-lang{cursor:pointer;border:none;background:none;padding:3px 7px;color:var(--dsw-alias-label-tertiary);font:500 11px/1.5 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.dshxsel-lang:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshxsel-lang[data-on]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary);font-weight:600}
.dshxsel-x{cursor:pointer;border:none;background:none;padding:2px 4px;border-radius:6px;color:var(--dsw-alias-label-tertiary);font:400 14px/1 system-ui,sans-serif}
.dshxsel-x:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshxsel-quote{margin:9px 11px 0;padding:6px 8px;max-height:54px;overflow:hidden;border-left:2px solid var(--dsw-alias-border-l3);color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.5;white-space:pre-wrap;word-break:break-word}
.dshxsel-body{padding:9px 12px 11px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-size:13px}
.dshxsel-wait{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px}
.dshxsel-dot{width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-brand-primary);animation:dshxsel-pulse 1.2s ease-in-out infinite}
.dshxsel-dot:nth-child(2){animation-delay:.15s}
.dshxsel-dot:nth-child(3){animation-delay:.3s}
@keyframes dshxsel-pulse{0%,100%{opacity:.2;transform:scale(.75)}50%{opacity:1;transform:scale(1)}}
.dshxsel-err{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:1.55}
.dshxsel-foot{display:flex;align-items:center;gap:6px;justify-content:flex-end;padding:7px 10px;border-top:.5px solid var(--dsw-alias-border-l2)}
.dshxsel-btn{cursor:pointer;border:.5px solid var(--dsw-alias-border-l2);background:none;border-radius:7px;padding:3px 9px;color:var(--dsw-alias-label-secondary);font:500 12px/1.5 system-ui,sans-serif}
.dshxsel-btn:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.dshxsel-spacer{flex:1}
.dshxsel-model{font-size:11px;color:var(--dsw-alias-label-tertiary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:150px}
`

    /**
     * 浮层组件：选区 → 按钮 → 面板。
     * @param props - 插槽属性（`t`）与 `apply` 注入的 `request`。
     */
    function ExplainOverlay(props) {
      const t = props.t
      const request = props.request
      const [target, setTarget] = useState(null)
      const [panel, setPanel] = useState(null)
      const [phase, setPhase] = useState('idle')
      const [answer, setAnswer] = useState('')
      const [model, setModel] = useState('')
      const [failure, setFailure] = useState('')
      const [language, setLanguage] = useState(readStoredLanguage)
      const rootRef = useRef(null)
      const panelRef = useRef(null)
      const abortRef = useRef(null)
      const seqRef = useRef(0)

      /** 取消进行中的请求并清空面板。 */
      const dismiss = useCallback(() => {
        seqRef.current += 1
        abortRef.current?.abort()
        abortRef.current = null
        setPanel(null)
        setTarget(null)
        setPhase('idle')
        setAnswer('')
        setFailure('')
        setModel('')
      }, [])

      /** 发起一次解释；旧请求先被取消，所以连点不会串答案。 */
      const run = useCallback((next, lang) => {
        seqRef.current += 1
        const seq = seqRef.current
        abortRef.current?.abort()
        const controller = new AbortController()
        abortRef.current = controller
        setPanel({ rect: next.rect, text: next.text, context: next.context })
        setPhase('loading')
        setAnswer('')
        setFailure('')
        setModel('')
        setTarget(null)
        // `auto` 表示不覆盖，交给插件配置决定；其余显式指定。
        const payload = { text: next.text, context: next.context }
        if (lang !== undefined && lang !== 'auto') payload.language = lang
        Promise.resolve()
          .then(() => request(payload, controller.signal))
          .then((result) => {
            if (seq !== seqRef.current) return
            if (result !== null && typeof result === 'object' && result.ok === true) {
              setAnswer(typeof result.explanation === 'string' ? result.explanation : '')
              const route = result.model === undefined || result.model === null
                ? ''
                : `${String(result.model.provider)} / ${String(result.model.model)}`
              const used = typeof result.language === 'string' ? ` · ${result.language.toUpperCase()}` : ''
              setModel(route === ''
                ? used.replace(' · ', '')
                : result.fallback === true ? `${route}${used} · ${tr(t, 'fallback')}` : `${route}${used}`)
              setPhase('ready')
              return
            }
            setFailure(describeFailure(result?.message) || tr(t, 'failed'))
            setPhase('error')
          })
          .catch((error) => {
            if (seq !== seqRef.current) return
            if (controller.signal.aborted) return
            setFailure(describeFailure(error) || tr(t, 'failed'))
            setPhase('error')
          })
          .finally(() => {
            if (seq === seqRef.current) abortRef.current = null
          })
      }, [request, t])

      // 选区监听：只在鼠标松开或键盘选完后读一次，拖选过程中不闪。
      useEffect(() => {
        const read = () => {
          const found = readSelection(rootRef.current)
          setTarget(found)
        }
        const clear = () => setTarget(null)
        const onSelectionChange = () => {
          const selection = window.getSelection()
          if (selection === null || selection === undefined || selection.isCollapsed) setTarget(null)
        }
        document.addEventListener('mouseup', read, true)
        document.addEventListener('keyup', read, true)
        document.addEventListener('selectionchange', onSelectionChange)
        window.addEventListener('scroll', clear, true)
        window.addEventListener('resize', clear)
        return () => {
          document.removeEventListener('mouseup', read, true)
          document.removeEventListener('keyup', read, true)
          document.removeEventListener('selectionchange', onSelectionChange)
          window.removeEventListener('scroll', clear, true)
          window.removeEventListener('resize', clear)
        }
      }, [])

      // Esc 关面板；点面板外面也关。
      useEffect(() => {
        if (panel === null) return undefined
        const onKeyDown = (event) => {
          if (event.key === 'Escape') dismiss()
        }
        const onMouseDown = (event) => {
          if (panelRef.current !== null && !panelRef.current.contains(event.target)) dismiss()
        }
        document.addEventListener('keydown', onKeyDown, true)
        document.addEventListener('mousedown', onMouseDown, true)
        return () => {
          document.removeEventListener('keydown', onKeyDown, true)
          document.removeEventListener('mousedown', onMouseDown, true)
        }
      }, [panel, dismiss])

      // 卸载时收尾，别留下在飞的请求。
      useEffect(() => () => {
        abortRef.current?.abort()
        abortRef.current = null
      }, [])

      const copy = useCallback(() => {
        if (answer === '') return
        try {
          void navigator.clipboard?.writeText(answer)
        } catch (_error) {
          // 剪贴板不可用时什么都不做。
        }
      }, [answer])

      const children = [h('style', { key: 'css' }, CSS)]

      if (target !== null && panel === null) {
        const spot = pillPlacement(target.rect)
        children.push(h('button', {
          key: 'pill',
          type: 'button',
          className: 'dshxsel-pill',
          style: { left: `${String(spot.left)}px`, top: `${String(spot.top)}px` },
          title: tr(t, 'title'),
          onMouseDown: (event) => {
            // 保住选区：按下按钮不能把用户刚选中的文字弄丢。
            event.preventDefault()
          },
          onClick: () => run(target, language),
        }, tr(t, 'action')))
      }

      if (panel !== null) {
        const spot = panelPlacement(panel.rect)
        const body = phase === 'loading'
          ? h('div', { key: 'b', className: 'dshxsel-wait' }, [
            h('span', { key: 'd1', className: 'dshxsel-dot' }),
            h('span', { key: 'd2', className: 'dshxsel-dot' }),
            h('span', { key: 'd3', className: 'dshxsel-dot' }),
            h('span', { key: 't' }, tr(t, 'loading')),
          ])
          : phase === 'error'
            ? h('div', { key: 'b', className: 'dshxsel-err' }, failure)
            : h('div', { key: 'b', className: 'dshxsel-body' }, answer)

        const feet = []
        if (model !== '') feet.push(h('span', { key: 'm', className: 'dshxsel-model', title: model }, model))
        feet.push(h('span', { key: 's', className: 'dshxsel-spacer' }))
        if (phase === 'error') {
          feet.push(h('button', {
            key: 'retry', type: 'button', className: 'dshxsel-btn', onClick: () => run(panel, language),
          }, tr(t, 'retry')))
        }
        if (phase === 'ready' && answer !== '') {
          feet.push(h('button', { key: 'copy', type: 'button', className: 'dshxsel-btn', onClick: copy }, tr(t, 'copy')))
        }

        children.push(h('div', {
          key: 'panel',
          ref: panelRef,
          className: 'dshxsel-panel',
          role: 'dialog',
          'aria-label': tr(t, 'title'),
          style: { left: `${String(spot.left)}px`, top: `${String(spot.top)}px`, width: `${String(spot.width)}px` },
        }, [
          h('div', { key: 'head', className: 'dshxsel-head' }, [
            h('span', { key: 't', className: 'dshxsel-title' }, tr(t, 'title')),
            h('div', { key: 'langs', className: 'dshxsel-langs', role: 'group', 'aria-label': 'Answer language' },
              LANGS.map((entry) => h('button', {
                key: entry.id,
                type: 'button',
                className: 'dshxsel-lang',
                'data-on': language === entry.id ? '1' : undefined,
                'aria-pressed': language === entry.id,
                title: entry.id === 'auto' ? 'Follow the plugin setting' : entry.id === 'zh' ? 'Answer in Chinese' : 'Answer in English',
                onMouseDown: (event) => {
                  event.preventDefault()
                },
                onClick: () => {
                  storeLanguage(entry.id)
                  setLanguage(entry.id)
                  // 面板已经开过就立刻用新语言重答一次。
                  if (panel !== null) run(panel, entry.id)
                },
              }, entry.label))),
            h('button', {
              key: 'x', type: 'button', className: 'dshxsel-x', title: tr(t, 'close'), 'aria-label': tr(t, 'close'), onClick: dismiss,
            }, '×'),
          ]),
          h('div', { key: 'quote', className: 'dshxsel-quote' }, panel.text),
          body,
          h('div', { key: 'foot', className: 'dshxsel-foot' }, feet),
        ]))
      }

      return h('div', { className: 'dshxsel-root', ref: rootRef }, children)
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          ctx.locale.register(LOCALE, TEXT)
        } catch (error) {
          console.warn('[dsh-explain-selection] locale', error)
        }
        // 同源 POST：浏览器自动带上本页的会话 cookie，Host 侧再由 `/api` 通道统一鉴权。
        const request = async (payload, signal) => {
          const response = await fetch(new URL('api/explain', document.baseURI), {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            credentials: 'same-origin',
            ...(signal === undefined ? {} : { signal }),
          })
          if (!response.ok) {
            throw new Error(response.status === 401
              ? 'This page session has expired — reload the page and try again.'
              : `Request failed (HTTP ${String(response.status)}).`)
          }
          return response.json()
        }
        const Entry = (props) => h(ExplainOverlay, { ...props, request })
        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'explain-selection',
          locale: LOCALE,
        }, Entry))
      },
    }
  },
})
