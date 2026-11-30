# dsh-selection-explain · 划词解释

在 [DSH](https://github.com/deepseek-ai/deepseek-harness) 的回复里选中任意一小段文字，旁边浮出一个「解释」按钮。按下去，就在原地弹出一个小面板解释它在这段上下文里到底指什么。

不新开会话、不往对话里插消息、不改写上下文——问完就把面板关掉，会话逻辑一点没被打扰。

## 安装

DSH 侧边栏「插件 / Plugins」→「添加插件 / Add plugin」，把下面这个地址粘进去：

```
https://github.com/x0717-zmy/dsh-selection-explain
```

装成功后刷新页面（F5）。不需要命令行，也不需要构建——这是个零依赖的纯 JS bundle。

## 用法

1. 在助手的回复里拖选你想弄明白的词、短语、报错或代码标识符（一小段，不是整段话）。
2. 选区下方（空间不够时在上方）浮出「解释」按钮，点它。
3. 面板里几秒内给出解释：第一句是结论，后面是必要的背景，紧扣上下文。
4. 关面板：右上角 ×、按 Esc、或者点面板外面。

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
| `provider` / `model` | 跟随默认模型 | 两个都写才覆盖，否则用「设置 → 模型」里的默认模型 |
| `debugLog` | 空 | 给一个文件路径，Host 每次解释追加一行诊断 |

想让它更"惜字"就把 `maxOutputTokens` 调到 300；模型解释代码时更啰嗦，可以调高。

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

## 排查

- **选中后没反应**：先刷新页面（Client 半要重新加载）；确认插件在侧边栏「插件」页里是开着的。
- **刷新也没有**：重启一次 DSH——浏览器模块的清单是进程启动时扫的。
- **面板报「还没配置模型」**：去「设置 → 模型」选一个默认模型，或者在配置里写死 `provider` + `model`。
- **面板报鉴权失败**：页面会话过期了，刷新页面。
- **想看到底发生了什么**：配置 `debugLog: C:\dsh-explain.log`，然后看这个文件。

## 离线自测

不启浏览器、不调模型，纯跑逻辑：

```
node test/host.test.mjs     # 路由注册、流式拼装、全部失败分支、重挂载安全
node test/client.test.mjs   # Client 半的注册契约：槽位、locale 命名空间
```

Node 用任意 20+ 版本；用 DSH 自带的那个也完全可以。
