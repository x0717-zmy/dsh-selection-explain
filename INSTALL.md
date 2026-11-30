# 安装 Explain Selection（dsh-selection-explain）

## 装它（大约 1 分钟，不需要命令行）

1. 打开 DSH 侧边栏的「插件 / Plugins」页面，点「添加插件 / Add plugin」。
2. 把仓库地址粘进输入框：

   ```
   https://github.com/x0717-zmy/dsh-selection-explain
   ```

3. 点「安装」。
4. 装成功后**刷新页面**（F5 或 Ctrl+R）。

## 用它

在助手的回复里拖选一小段文字（不超过 600 字），选区旁边会浮出 `explain` 按钮；点它，原地弹出解释面板。
关面板：右上角 ×、按 Esc、或点面板外面。

界面文案全是英文，答案默认也是英文。想要中文答案，在 profile 配置里给这条插件加一行 `language: zh`（或 `auto` 让它跟上下文）。

## 三条常见问题

- **选词没反应**：先在插件页确认「Explain Selection」是开着的，再刷新一次页面。Client 半是浏览器模块，装完必须刷新。
- **刷新后还是没有按钮**：把 DSH 整个关掉重开一次（浏览器模块的清单在进程启动时扫一遍）。
- **面板说 `No model is configured`**：去「设置 → 模型」选一个默认模型，或者在插件配置里写死 `provider` + `model`。

## 卸载

插件页里找到「Explain Selection」，删除即可。从仓库装的是副本，删除不会碰任何源码文件夹。

## 说明

- 它只是在页面浮层里加一个按钮：不建会话、不往对话里插消息，解释内容也不会进对话历史（要留档就点面板里的 `Copy`）。
- 按 DSH 当前的客户端/宿主内部接口写的（`connection.fetch.register`、`ctx.llm.stream`、`shell.overlay`）。DSH 大版本变化后可能需要小改；装完先试一次划词就知道能不能用。
