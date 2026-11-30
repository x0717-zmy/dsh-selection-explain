/**
 * 划词解释 — Host 半。
 *
 * 一个精确的 Fetch 路由（`POST /api/explain`），挂在 Connection 的 fetch 注册表上。
 * 它跟着 `/api` 通道走：先过 Host/Origin 校验，再做浏览器会话鉴权，
 * 所以只有这个页面能调，别人的网页发不出可用请求。
 *
 * 每次调用是一次独立的模型流式请求 —— 不建 Session、不写事件、不进消息历史，
 * 也就不会打断或污染当前对话。
 *
 * @module dsh-explain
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

/** 解释器的指令：短、直给、贴着上下文。 */
const SYSTEM_PROMPT = [
  '你是一个术语解释助手。用户从一段技术对话里选中了一小段文字，想知道它在这里的确切含义。',
  '',
  '只解释被选中的内容，并且紧扣给出的上下文：',
  '1. 第一句直接给结论：它是什么、在这段话里指什么。',
  '2. 然后补最少量的背景：为什么这里会出现它、它和上下文其他部分的关系。',
  '3. 纯文本，150 字以内。不要标题、不要列表符号、不要 Markdown 强调、不要重复原文、不要客套。',
  '4. 选中的是代码标识符、命令、参数或报错时，说明它在当前上下文里的作用，不要逐行讲解。',
  '5. 上下文不足以确定含义时，给出最可能的解释，并说明哪里不确定。',
].join('\n')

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
  return {
    maxOutputTokens: positiveInt(config.maxOutputTokens, 800, 4000),
    timeoutMs: positiveInt(config.timeoutMs, 45000, 300000),
    maxSelectionChars: positiveInt(config.maxSelectionChars, 600, 4000),
    maxContextChars: positiveInt(config.maxContextChars, 4000, 12000),
    provider: nonEmpty(config.provider),
    model: nonEmpty(config.model),
  }
}

/**
 * 这次调用走哪个 provider/model：显式配置优先，否则跟随「默认模型」设置。
 * @param ctx - 插件上下文。
 * @param config - 归一化后的配置。
 */
function resolveRoute(ctx, config) {
  if (config.provider !== undefined && config.model !== undefined) {
    return { provider: config.provider, model: config.model }
  }
  const current = ctx.get('agentDefaultModel')?.currentSelection?.()
  if (current !== undefined && typeof current.provider === 'string' && typeof current.model === 'string') {
    return { provider: current.provider, model: current.model }
  }
  return undefined
}

/**
 * 把选中文本和上下文框成一条用户消息。
 * 用 JSON 承载：正文里的引号、换行、分隔符没办法伪装成指令。
 * @param text - 选中的文字。
 * @param context - 含这段文字的更宽片段。
 */
function framePrompt(text, context) {
  return [
    '请解释下面 JSON 里 selection 在 context 中的含义。',
    '',
    JSON.stringify({ selection: text, context }, null, 2),
  ].join('\n')
}

/** 失败响应；`message` 直接展示给人看。 */
function fail(message, code) {
  return { ok: false, message, code: code ?? 'explain/failed' }
}

/**
 * 一次解释：流式读完全部增量，只留可见文本。
 * @param ctx - 提供 llm 服务的上下文。
 * @param config - 归一化后的配置。
 * @param payload - 浏览器传来的 `{ text, context }`。
 * @param signal - 请求被取消（关面板、断开）时触发的信号。
 */
async function explain(ctx, config, payload, signal) {
  if (payload === null || typeof payload !== 'object') return fail('请求格式不对：需要 { text, context }。', 'explain/bad-request')
  const text = typeof payload.text === 'string' ? payload.text.trim() : ''
  if (text === '') return fail('没有选中任何文字。', 'explain/empty-selection')
  if (text.length > config.maxSelectionChars) {
    return fail(
      `选中的内容太长了（${String(text.length)} 字，上限 ${String(config.maxSelectionChars)} 字）。请只选需要解释的那一小段。`,
      'explain/selection-too-long',
    )
  }

  const context = typeof payload.context === 'string' ? payload.context.trim() : ''
  const route = resolveRoute(ctx, config)
  if (route === undefined) {
    return fail('还没配置模型：请在「设置 → 模型」里选一个默认模型，或在这条插件配置里写上 provider 和 model。', 'explain/no-route')
  }

  const trimmedContext = context.length > config.maxContextChars ? context.slice(0, config.maxContextChars) : context
  const messages = [{
    role: 'user',
    content: [{ type: 'text', text: framePrompt(text, trimmedContext) }],
  }]

  const timer = new AbortController()
  const timeout = setTimeout(() => {
    timer.abort(new Error('timeout'))
  }, config.timeoutMs)
  const combined = signal === undefined ? timer.signal : AbortSignal.any([signal, timer.signal])

  let answer = ''
  let finish
  try {
    for await (const chunk of ctx.llm.stream({
      provider: route.provider,
      model: route.model,
      messages,
      system: SYSTEM_PROMPT,
      maxTokens: config.maxOutputTokens,
      signal: combined,
    })) {
      if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') answer += chunk.text
      else if (chunk?.type === 'finish') finish = chunk.reason
    }
  } catch (error) {
    return fail(`解释失败：${error instanceof Error ? error.message : String(error)}`)
  } finally {
    clearTimeout(timeout)
  }

  const kind = finish?.kind
  if (kind === 'error' || kind === 'aborted') {
    const detail = finish?.failure?.message ?? (kind === 'aborted' ? '调用被取消（超时或断开）。' : '模型返回错误。')
    return fail(`解释失败：${String(detail)}`, `explain/${String(finish?.failure?.code ?? kind)}`)
  }

  const explanation = answer.trim()
  if (explanation === '') {
    return fail(kind === 'max-tokens' ? '模型只输出到上限就被截断了，没拿到内容。' : '模型没有给出任何内容。', 'explain/empty-answer')
  }
  const body = kind === 'max-tokens' ? `${explanation}\n\n（输出达到长度上限，可能不完整。）` : explanation
  return { ok: true, explanation: body, model: route }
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
          return Response.json(fail(`内部错误：${error instanceof Error ? error.message : String(error)}`))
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
  }, 'dsh-explain: /api/explain route')
}
