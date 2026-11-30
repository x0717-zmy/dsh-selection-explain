/**
 * 划词解释 — Host 半。
 *
 * 一个精确的 Fetch 路由（`POST /api/explain`），挂在 Connection 的 fetch 注册表上。
 * 它跟着 `/api` 通道走：先过 Host/Origin 校验，再做浏览器会话鉴权，所以只有这个页面能调。
 *
 * 每次调用是一次独立的模型流式请求 —— 不建 Session、不写事件、不进消息历史，
 * 也就不会打断或污染当前对话。
 *
 * 跟厂商无关：走哪个 provider/model 完全由配置决定，任何注册到 DSH LLM 服务的路由
 * （DeepSeek、OpenAI、Claude、Gemini、Kimi、本地 Ollama、任意 OpenAI 兼容网关……）都能用。
 *
 * @module dsh-selection-explain
 */

import { appendFileSync } from 'node:fs'

/**
 * 诊断日志路径；默认为空，也就是不写任何文件。
 * 排障时在 profile patch 里给这一行加 `debugLog: <路径>` 即可。
 */
let DEBUG_LOG = ''

/** 写一行诊断（尽力而为，失败不影响插件）。 */
function debug(line) {
  if (DEBUG_LOG === '') return
  try {
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${line}\n`)
  } catch (_error) {
    // 诊断是尽力而为。
  }
}

/** 路由路径；必须在 `/api` 通道下，Connection 的 `endpointFromPath` 才认。 */
const PATH = '/api/explain'

/** Cordis 插件名。 */
export const name = 'explain-selection'

/** 依赖的服务：模型流式调用 + 浏览器传输通道。 */
export const inject = ['llm', 'connection']

/** 中文解释指令。 */
const SYSTEM_ZH = [
  '你是一个术语解释助手。用户从一段技术对话里选中了一小段文字，想知道它在这里的确切含义。',
  '',
  '只解释被选中的内容，并且紧扣给出的上下文：',
  '1. 第一句直接给结论：它是什么、在这段话里指什么。',
  '2. 然后补最少量的背景：为什么这里会出现它、它和上下文其他部分的关系。',
  '3. 纯文本，150 字以内。不要标题、不要列表符号、不要 Markdown 强调、不要重复原文、不要客套。',
  '4. 选中的是代码标识符、命令、参数或报错时，说明它在当前上下文里的作用，不要逐行讲解。',
  '5. 上下文不足以确定含义时，给出最可能的解释，并说明哪里不确定。',
].join('\n')

/** 英文解释指令（与中文版逐条对应，不是逐字翻译）。 */
const SYSTEM_EN = [
  'You are a term explainer. The user selected a short passage inside a technical conversation and wants to know what it means there.',
  '',
  'Explain only the selected text, tightly bound to the given context:',
  '1. State the answer in the first sentence: what it is, what it refers to here.',
  '2. Then add only the background needed: why it appears here, how it relates to the rest.',
  '3. Plain text, under 150 words. No headings, no bullets, no markdown emphasis, no restating the source, no pleasantries.',
  '4. If the selection is a code identifier, command, flag or error message, say what it does in this context; do not walk through it line by line.',
  '5. If the context cannot settle the meaning, give the most likely reading and say what is uncertain.',
].join('\n')

/**
 * 中文用户消息前缀。
 * 必须点明「解释的是文字本身，不是字段名」——否则模型会去解释 selection 这个词。
 */
const FRAME_ZH = '下面 JSON 里，selection 是要解释的原文，context 是它所在的上下文。请解释 selection 这段文字在 context 里的含义（解释这段文字本身，不是解释字段名）。'

/** 英文用户消息前缀，与中文同义。 */
const FRAME_EN = 'The JSON below has two fields: "selection" is the passage to explain, "context" is the text around it. Explain what the selection passage means in that context — explain the passage itself, not the field names.'

/** 正整数读数，越界回落。 */
function positiveInt(value, fallback, max) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), max)
}

/** 非空字符串读数。 */
function nonEmpty(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/**
 * 归一化插件配置。没有 Schemastery 声明，所以手写校验；
 * 非法值只降级、不抛错 —— 配置写坏不该让插件起不来。
 * @param raw - profile patch 里这一行的 `config`。
 */
function resolveConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  const routes = []
  if (Array.isArray(config.routes)) {
    for (const entry of config.routes) {
      if (entry === null || typeof entry !== 'object') continue
      const provider = nonEmpty(entry.provider)
      const model = nonEmpty(entry.model)
      if (provider !== undefined && model !== undefined) routes.push({ provider, model })
    }
  }
  const language = config.language === 'auto' || config.language === 'zh' || config.language === 'en'
    ? config.language
    : 'en'
  return {
    maxOutputTokens: positiveInt(config.maxOutputTokens, 800, 8000),
    timeoutMs: positiveInt(config.timeoutMs, 45000, 300000),
    maxSelectionChars: positiveInt(config.maxSelectionChars, 600, 4000),
    maxContextChars: positiveInt(config.maxContextChars, 4000, 12000),
    provider: nonEmpty(config.provider),
    model: nonEmpty(config.model),
    routes,
    language,
  }
}

/**
 * 排一条「尝试顺序」：显式指定的 → `routes` 里列的 → 默认模型。
 * 任何一条出了字就用它，所以某个 provider 没配凭据 / 不存在也不会让按钮失灵。
 * @param ctx - 插件上下文。
 * @param config - 归一化后的配置。
 */
function routePlan(ctx, config) {
  const plan = []
  const push = (entry) => {
    if (entry === null || entry === undefined) return
    const provider = nonEmpty(entry.provider)
    const model = nonEmpty(entry.model)
    if (provider === undefined || model === undefined) return
    if (plan.some((route) => route.provider === provider && route.model === model)) return
    plan.push({ provider, model })
  }
  push({ provider: config.provider, model: config.model })
  for (const route of config.routes) push(route)
  push(ctx.get('agentDefaultModel')?.currentSelection?.())
  return plan
}

/**
 * 决定用哪种语言解释。顺序：请求里的 override（面板上选的）→ 配置 → `auto` 时看汉字占比。
 * 技术对话通常是中文上下文里夹英文术语，`auto` 这时仍然用中文解释。
 * @param config - 归一化后的配置。
 * @param text - 选中的文字。
 * @param context - 上下文。
 * @param override - 请求里带的语言偏好：`en` / `zh` / `auto`，其它值忽略。
 */
function pickLanguage(config, text, context, override) {
  const requested = override === 'zh' || override === 'en' || override === 'auto' ? override : config.language
  if (requested === 'zh' || requested === 'en') return requested
  const sample = `${text}${context}`
  const cjk = (sample.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/gu) ?? []).length
  const dense = sample.replace(/\s+/gu, '').length
  if (dense === 0) return 'zh'
  return cjk / dense > 0.15 ? 'zh' : 'en'
}

/**
 * 把选中文本和上下文框成一条用户消息。
 * 用 JSON 承载：正文里的引号、换行、分隔符没办法伪装成指令。
 * @param text - 选中的文字。
 * @param context - 含这段文字的更宽片段。
 * @param language - `zh` 或 `en`。
 */
function framePrompt(text, context, language) {
  return [
    language === 'zh' ? FRAME_ZH : FRAME_EN,
    '',
    JSON.stringify({ selection: text, context }, null, 2),
  ].join('\n')
}

/** 失败响应；`message` 直接展示给人看。 */
function fail(message, code) {
  return { ok: false, message, code: code ?? 'explain/failed' }
}

/**
 * 对一条路由做一次尝试：流式读完，只留可见文本。
 * 无论成功失败都返回结构化结果、不抛错 —— 上层拿它决定要不要换下一条路由。
 * @param ctx - 提供 llm 服务的上下文。
 * @param config - 归一化后的配置。
 * @param route - `{ provider, model }`。
 * @param messages - 用户消息数组。
 * @param system - 系统指令。
 * @param signal - 取消信号。
 */
async function attempt(ctx, config, route, messages, system, signal) {
  const timer = new AbortController()
  const timeout = setTimeout(() => {
    timer.abort(new Error('timeout'))
  }, config.timeoutMs)
  const combined = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal])

  let text = ''
  let finish
  let threw
  try {
    for await (const chunk of ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      messages,
      system,
      maxTokens: config.maxOutputTokens,
      signal: combined,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
      else if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    threw = error
  } finally {
    clearTimeout(timeout)
  }

  const kind = finish?.kind
  const detail = finish?.failure?.message
    ?? (threw === undefined ? undefined : threw instanceof Error ? threw.message : String(threw))
    ?? (kind === 'aborted' ? 'cancelled (timeout or disconnect).' : undefined)
  return {
    route,
    text: text.trim(),
    kind,
    code: finish?.failure?.code ?? (threw === undefined ? kind : 'explain/throw'),
    detail,
  }
}

/**
 * 一次解释：按尝试顺序逐条路由调用，第一条出字的就是答案。
 * @param ctx - 提供 llm 服务的上下文。
 * @param config - 归一化后的配置。
 * @param payload - 浏览器传来的 `{ text, context }`。
 * @param signal - 请求被取消（关面板、断开）时触发的信号。
 */
async function explain(ctx, config, payload, signal) {
  if (payload === null || typeof payload !== 'object') return fail('Bad request: expected { text, context }.', 'explain/bad-request')
  const text = typeof payload.text === 'string' ? payload.text.trim() : ''
  if (text === '') return fail('Nothing is selected.', 'explain/empty-selection')
  if (text.length > config.maxSelectionChars) {
    return fail(
      `Selection is too long (${String(text.length)} chars, limit ${String(config.maxSelectionChars)}). Select just the part you need explained.`,
      'explain/selection-too-long',
    )
  }

  const context = typeof payload.context === 'string' ? payload.context.trim() : ''
  const plan = routePlan(ctx, config)
  if (plan.length === 0) {
    return fail('No model is configured: pick a default model in Settings → Models, or set provider and model on this plugin row.', 'explain/no-route')
  }

  const language = pickLanguage(config, text, context, payload.language)
  const system = language === 'zh' ? SYSTEM_ZH : SYSTEM_EN
  const trimmedContext = context.length > config.maxContextChars ? context.slice(0, config.maxContextChars) : context
  const messages = [{
    role: 'user',
    content: [{ type: 'text', text: framePrompt(text, trimmedContext, language) }],
  }]

  const failures = []
  for (const [index, route] of plan.entries()) {
    debug(`attempt ${String(index)} ${route.provider}/${route.model}`)
    const outcome = await attempt(ctx, config, route, messages, system, signal)
    if (outcome.text !== '') {
      const note = outcome.kind === 'max-tokens'
        ? '\n\n(Output hit the length cap; the answer may be incomplete.)'
        : outcome.kind === 'error' || outcome.kind === 'aborted'
          ? '\n\n(The answer was interrupted; the text above is incomplete.)'
          : ''
      const value = { explanation: `${outcome.text}${note}`, model: route, language }
      if (index > 0) value.fallback = true
      debug(`answered by ${route.provider}/${route.model} index=${String(index)} kind=${String(outcome.kind)}`)
      return { ok: true, ...value }
    }
    failures.push(`${route.provider}/${route.model}: ${outcome.detail ?? (outcome.kind === 'max-tokens' ? 'truncated before any text' : 'returned no content')}`)
    debug(`attempt ${String(index)} failed: ${String(outcome.code)}`)
    if (signal?.aborted) return fail('Explain was cancelled.', 'explain/aborted')
  }

  return fail(`Explain failed — ${failures.join(' | ')}`, 'explain/all-routes-failed')
}

/**
 * 挂上路由。注册属于当前插件 fiber，卸载即摘除。
 * @param ctx - 插件上下文。
 * @param config - profile patch 里的行配置。
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config)
  if (typeof config?.debugLog === 'string' && config.debugLog !== '') DEBUG_LOG = config.debugLog
  const connection = Reflect.get(ctx, 'connection')
  if (connection === undefined) {
    debug('no connection service; route not registered')
    return
  }
  ctx.effect(() => {
    const route = {
      path: PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          const payload = await request.json()
          const result = await explain(ctx, resolved, payload, request.signal)
          debug(`answered ok=${String(result.ok)}`)
          return Response.json(result)
        } catch (error) {
          debug(`threw ${String(error)}`)
          return Response.json(fail(`Internal error: ${error instanceof Error ? error.message : String(error)}`))
        }
      },
    }
    try {
      const dispose = connection.fetch.register(route)
      debug('route registered')
      return dispose
    } catch (error) {
      // 注册表拒绝重复路径。重挂载时若上一条尚未摘除，就沿用已有的那条，
      // 保证开关插件永远不会把这个功能弄坏。
      debug(`register refused: ${error instanceof Error ? error.message : String(error)}`)
      return () => {}
    }
  }, 'dsh-selection-explain: /api/explain route')
}
