# turn-diff

Claude Code 的一个 mod：按「轮」记录每次对话里 Claude 改动的文件，并在侧边面板里用 git diff 的样式显示。一轮指你发出一条消息到 Claude 答完为止。

Claude Code 自带的 Changes 面板显示的是整个会话或分支的累计改动；这个 mod 回答的是另一个问题：**刚才这一轮到底改了什么**。

## 功能

- 每轮对话一条记录，标题是你那条消息的开头，下面是文件数和 `+` / `−` 行数。
- 文件栏带 `A` / `M` / `D` 标记，点击折叠或展开。
- 桌面 app 里按 Changes 面板的样式绘制：新旧两列行号、增删行浅色底、未改动的行折叠成一行计数。终端等其他界面使用引擎自带的 diff 绘制。
- 「‹ 上一轮」「下一轮 ›」「最新」在各轮之间切换，默认跟随最新一轮。
- 输入框上方常驻一行「± 文件变更」按钮，点击打开或关闭面板；这一行可以用右端的「×」隐藏，在面板里随时恢复。
- 只记录当前工作区（会话的项目根目录）内的文件；工作区外的临时脚本、其他项目的文件一律忽略。

## 安装

在 shell 里：

```bash
claude plugin install turn-diff --marketplace zhu0823/turn-diff
```

或者在终端会话的提示符下：

```
/plugin install turn-diff --marketplace zhu0823/turn-diff
```

随后按提示输入 `y` 添加市场，再选择安装范围（选用户级，所有会话都会加载）。

桌面 app 的 Code 标签页里 `/plugin` 不可用：点输入框旁的 +，选 Plugins，用 `zhu0823/turn-diff` 添加市场，再添加插件。在终端里装到用户级的 mod，桌面 app 的本地会话同样会加载。

## 使用

- 点输入框上方的「± 文件变更」，或输入 `/turn-diff`，打开或关闭面板。
- 面板顶部右侧的「隐藏悬浮按钮 / 显示悬浮按钮」控制输入框上方那一行是否显示；隐藏后用 `/turn-diff` 打开面板。

## 记录的范围与限制

改动来自 Claude 的工具调用结果，不是对磁盘的监视：

- `Edit`、`Write`、`NotebookEdit` 的改动完整记录。
- `Bash` 命令：命令结束后会复查本轮已经改过的文件，被删除的标成 `D`，内容变了的补一段 diff。**只被 Bash 改过、本轮没有被上述工具碰过的文件不会出现**。
- 你手动改的文件、其他进程改的文件不会出现。
- 同一文件一轮内改多次，按次分段显示，不合并成一份净 diff。
- 只保存改动的片段，所以「N 行未改动」不能展开。
- 单次工具调用的 diff 超过约 3 万字符、单个文件每轮超过约 6 万字符会被截断并提示；超过 400 KB 的文件不做 Bash 后的内容比对。
- 记录保存在会话内，最多最近 50 轮；会话重启后清空。

## 开发

需要 Claude Code 2.1.331 或更新版本（面板用到了较新的布局属性）。

```bash
claude plugin validate .
```

```bash
claude plugin test .
```

把本目录作为市场添加并安装后，引擎直接读取这个目录，改完代码执行 `/reload-plugins` 即可生效，不需要重新安装：

```bash
claude plugin marketplace add /path/to/turn-diff
```

```bash
claude plugin install turn-diff@turn-diff
```

目录结构：

- `hooks/register.tsx`：事件钩子与面板绘制。
- `hooks/diff.ts`：从工具结果里取出改动、行级比对、把补丁读回成行。
- `types/index.d.ts`：会话状态的类型声明。
- `tests/`：`claude plugin test` 运行的测试。

## 许可

MIT
