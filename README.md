# dsh-selection-explain · 划词解释

在 [DSH](https://github.com/deepseek-ai/deepseek-harness) 的回复里选中任意一小段文字，旁边浮出一个 `explain` 按钮。按下去，就在原地弹出一个小面板解释它在这段上下文里到底指什么。

不新开会话、不往对话里插消息、不改写上下文——问完就把面板关掉，会话逻辑一点没被打扰。

## 安装

DSH 侧边栏「插件 / Plugins」→「添加插件 / Add plugin」，把下面这个地址粘进去：

```
https://github.com/x0717-zmy/dsh-selection-explain
```

装成功后刷新页面（F5）。不需要命令行，也不需要构建——这是个零依赖的纯 JS bundle。

## 用法

1. 在助手的回复里拖选你想弄明白的词、短语、报错或代码标识符（一小段，不是整段话）。
2. 选区下方（空间不够时在上方）浮出 `explain` 按钮，点它。
3. 面板里几秒内给出解释：第一句是结论，后面是必要的背景，紧扣上下文。
4. **面板右上角可以切答案语言**：`Auto` / `EN` / `中文`。切换会立刻用新语言重答一次，选择记在浏览器里，下次还是它。
5. 关面板：右上角 ×、按 Esc、或者点面板外面。

`Auto` 的意思是"不覆盖，按插件配置来"——配置默认英文；把配置写成 `language: auto` 才会按上下文自动判断。

按钮只在选区 1–600 字时出现；超长选区不弹按钮（那不是"名词"）。

## 它是怎么做到不干扰会话的

| 走的路 | 为什么 |
|---|---|
| 独立的 `POST /api/explain` 路由 | 复用 `/api` 通道的回环 + 浏览器会话鉴权，只有这个页面能调 |
| 直接调 `ctx.llm.stream()` | 一次独立的模型请求：不建 Session、不写事件、不进消息历史 |
| 渲染在 `shell.overlay` | 框架级浮层，不占布局、不碰对话 DOM |

代价是：解释问答**不会**留在会话记录里（这正是目的）。需要留档的话，面板右下角有「复制」。

## 配置

全部可选，写在插件的 `cordis.patch.yml` 里，或者在你的 profile patch 里覆盖同 id 的行：

| 字段 | 默认 | 说明 |
|---|---|---|
| `maxOutputTokens` | `800` | 解释长度上限（token） |
| `timeoutMs` | `45000` | 单次调用超时 |
| `maxSelectionChars` | `600` | 超过就不弹按钮 |
| `maxContextChars` | `4000` | 送给模型的上下文截断长度 |
| `language` | `en` | 答案语言默认值：`en` / `zh` / `auto`（跟上下文）。面板上的 `Auto / EN / 中文` 会覆盖它，面板选择存在浏览器里 |
| `provider` / `model` | 跟随默认模型 | 两个都写才覆盖，否则用「设置 → 模型」里的默认模型 |
| `routes` | 空 | 备用路由，按顺序退，见下文 |
| `debugLog` | 空 | 给一个文件路径，Host 每次解释追加一行诊断 |

想让它更"惜字"就把 `maxOutputTokens` 调到 300；模型解释代码时更啰嗦，可以调高。

想让**默认**答案语言变中文（面板上不选的时候生效），加一行（不用重装，配置热生效）：

```yaml
- id: explain-selection
  config:
    language: zh
```

`language: auto` 则按选区 + 上下文的汉字占比自动选（阈值 15%，中文对话里解释英文术语仍是中文答）。

## 换成 GPT / 任意 OpenAI 兼容端点

插件跟厂商无关：它只调 DSH 的 `ctx.llm.stream()`，走哪个 provider 由配置决定。所以接 OpenAI（ChatGPT）或任何 `openai-completions` 网关都是改配置，不改代码。

**1）挂上多 provider 适配器**（profile patch，即 `~/.dsh/profiles/<profile>/cordis.patch.yml`）：

```yaml
- insert:
    - id: llm-pi-ai
      name: '@deepseek-ai/dsh-llm-pi-ai'
```

**2）声明 provider 路由**。`apiKeyEnv` 只是**凭据引用名**，不是 key 本身——key 既不进配置文件，也不进浏览器：

```yaml
- id: llm-pi-ai
  config:
    providers:
      openai:
        apiKeyEnv: OPENAI_API_KEY
      # 第三方 / 自建 OpenAI 兼容网关
      my-gateway:
        api: openai-completions
        baseURL: https://gateway.example/v1
        apiKeyEnv: MY_GATEWAY_KEY
        models:
          - id: my-model
            contextWindow: 128000
```

**3）把 key 存进 DSH 的凭据库**。最省事是在「设置 → 模型」里粘贴；也可以走 `credentials/set`（引用名必须是合法的环境变量名，如 `OPENAI_API_KEY`）。存好之后设置立刻对下一次请求生效，不用重启。

**4）选谁用 GPT**，二选一：

```yaml
# 只让「解释」用 GPT，agent 继续用 DeepSeek
- id: explain-selection
  config:
    provider: openai
    model: gpt-4o-mini
```

或者直接在「设置 → 模型」里把默认模型换成 GPT——整个 agent 跟着换，解释也自动跟着。

### 实际发出的报文（本地 OpenAI 兼容端点实测）

```http
POST {baseURL}/chat/completions
authorization: Bearer <凭据>
{"model":"…","stream":true,
 "messages":[{"role":"system","content":"你是一个术语解释助手…"},
             {"role":"user","content":"请解释下面 JSON 里 selection 在 context 中的含义。\n\n{…}"}]}
```

解释文本从 SSE 增量拼回来；`max-tokens` 截断会带提示返回，不会静默丢内容。

> **推理型模型注意**：会先输出 reasoning token 的模型（o 系、gpt-5 系、deepseek-reasoner 等）把 `maxOutputTokens` 调到 2000 左右，否则可能还没开始正式回答就被截断。

## 全模型兼容

插件不认厂商，只认「DSH 里注册了哪条路由」。所以 DSH 能接多少模型，它就能用多少：

| 来源 | 怎么来 | 例子 |
|---|---|---|
| DeepSeek（套装自带） | 不用配 | `deepseek-account`、`deepseek-api-key` |
| pi-ai 目录里的 provider | 挂 `dsh-llm-pi-ai` | `openai`、`anthropic`、`google`、`google-vertex`、`amazon-bedrock`、`openrouter`、`groq`、`mistral`、`cerebras`、`fireworks`、`together`、`moonshotai`（Kimi）、`minimax`、`nvidia`、`huggingface`、`azure-openai-responses`、`github-copilot`、`cloudflare-workers-ai` |
| 任意 OpenAI 兼容网关 | `api: openai-completions` + `baseURL` | Ollama、LM Studio、vLLM、one-api / new-api、公司内网网关 |

为了「接哪个都不掉链子」，插件做了三件事：

1. **路由回退**：`provider`/`model` 优先，然后按 `routes` 顺序试，最后回落到默认模型。某条路由没配凭据、模型不存在、网关 502 —— 自动换下一条；只要有一条出了字就正常显示，面板右下角标 `fallback`。
2. **语言可切**：默认英文回答；`language: zh` 中文回答；`language: auto` 跟上下文（中文对话里解释英文术语仍是中文答）。
3. **不丢半截答案**：流的最后一步报错（限流、断连）时，已经收到的文字会带 `incomplete` 提示返回，而不是整个失败。

```yaml
- id: explain-selection
  config:
    provider: openai
    model: gpt-4o-mini
    routes:                       # 出字为准，按顺序退
      - provider: anthropic
        model: claude-sonnet-4-5
      - provider: deepseek-account
        model: deepseek-flash
    language: auto                # en（默认）| zh | auto
    maxOutputTokens: 2000
```

每条路由用自己的 `timeoutMs`（默认 45s），所以 N 条都没人应答时，最坏要等 N×timeout。想更快失败就把 `timeoutMs` 调小。

## 文件

```
package.json        插件清单：dsh.bundle.patch + dsh.client
cordis.patch.yml    插入 explain-selection 这一行
index.js            Host 半：路由 + 一次模型调用
client.js           Client 半：shell.overlay 里的浮动按钮与面板
locale/{en,zh}.json 插件管理页显示的标题与描述
icon.svg            插件图标
test/               两个离线自测
INSTALL.md          发给别人的安装说明（随包发布）
```

## 分享给别人

两种方式，任选其一：

**A. GitHub（推荐）** —— 对方在插件页「添加插件」里粘这个仓库地址：

```
https://github.com/x0717-zmy/dsh-selection-explain
```

**B. 单个文件** —— `pnpm pack` 产出的 `.tgz`（零依赖、零构建，约 14 KB）。对方存到任意目录，把 `.tgz` 的完整路径粘进「添加插件」。细节见 `INSTALL.md`。

**注意：** 用「文件夹路径」安装时，profile 里建立的是指向该文件夹的链接（junction）。之后如果在插件页把插件删掉（或换装另一个版本），pnpm 会沿着这个链接清理，**可能把你那个文件夹里的内容清空**。所以：

- 分发优先用 GitHub 或 `.tgz`（装的都是副本，卸载不碰任何文件夹）；
- 如果确实要按文件夹安装，先把文件夹复制一份再装；
- 装好之后不要在不同来源（文件夹 ↔ tgz）之间来回切换。

## 升级

改完、跑完测试、推上去：

```
git commit -am "..." && git push
git tag v1.2.0 && git push origin v1.2.0
```

装的人怎么拿新版：插件页**卸载再装**（DSH 插件不会自动升级）。

⚠️ **实测过的坑**：同名包卸载重装后，**浏览器那一半刷新页面就换新**，但**宿主那一半还在跑进程里缓存的旧模块**——要重启一次 DSH 才会加载新代码。所以升级后如果行为没变，先重启再说。全新安装没有这个问题。

两半是向后兼容的：旧宿主只回 `{ok, explanation, model}`，新客户端照常显示，只是少了「已回退」标记。

## 排查

- **选中后没反应**：先刷新页面（Client 半要重新加载）；确认插件在侧边栏「插件」页里是开着的。
- **刷新也没有**：重启一次 DSH——浏览器模块的清单是进程启动时扫的。
- **面板报 `Explain failed — a: … | b: …`**：那是每条路由各自的失败原因，按它去修（没凭据就存 key，模型名不对就改 `model`）。
- **面板报 `No model is configured`**：去「设置 → 模型」选一个默认模型，或者在配置里写死 `provider` + `model`。
- **面板报鉴权失败**：页面会话过期了，刷新页面。
- **想看到底发生了什么**：配置 `debugLog: C:\dsh-explain.log`，然后看这个文件（每次尝试的 provider/model 和结果都有一行）。

## 离线自测

不启浏览器、不调模型，纯跑逻辑：

```
node test/host.test.mjs     # 路由注册、流式拼装、路由回退、语言选择、全部失败分支、重挂载安全
node test/client.test.mjs   # Client 半的注册契约：槽位、locale 命名空间
```

Node 用任意 20+ 版本；用 DSH 自带的那个也完全可以。
