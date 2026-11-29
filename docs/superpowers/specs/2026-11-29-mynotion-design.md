# MyNotion 设计文档

> 状态：待用户确认（Ready for Approval）  
> 日期：2026-11-29  
> 目标目录：`d:\Project\mynotion`

---

## 1. 意图与背景（Why）

用户希望打造一款**个人本地使用的类 Notion Markdown 笔记工具，内置 AI 助手并支持接入 MCP**。

核心驱动力：
- **本地掌控与程序员友好**：日常主要用于记录编程与技术相关笔记，希望笔记以本地文件形式保存，不依赖云端锁死，便于随时备份或配合 Git / 外部编辑器使用。
- **Notion 级编辑体验**：不止是纯文本 Markdown 编辑器，希望尽可能把 Notion 的丰富块编辑体验、文档组织能力和结构化视图（表格/看板）都融入编辑器中。
- **真正能干活的 AI + 完整 MCP 扩展**：AI 不只是陪聊窗口，而是能在笔记库内承担写稿、改写、整理归类、检索历史笔记、提取并跟进笔记任务等工作；当需要操作笔记库之外的外部接口（含需要 OAuth 授权登录的托管云端服务）时，通过标准 **MCP（Model Context Protocol）** 协议扩展，而不是把笔记软件变成不受控的本地终端/IDE。

---

## 2. 目标、非目标与反目标

### 2.1 核心目标（Goals）
1. **本地标准 `.md` 笔记库（Vault）**：
   - 任意本地文件夹均可作为笔记库打开或切换。
   - 每篇笔记对应真实可读的 `.md` 文件，支持外部编辑器（如 VS Code、Git）同时修改并安全同步。
   - 粘贴/拖入的图片保存在笔记库根目录的 `assets/` 目录，并以相对路径引用（兼顾 VS Code / GitHub 直接渲染）。
2. **尽可能完整的 Notion 风格编辑器**：
   - 块级编辑交互：`/` 斜杠命令菜单、块左侧拖拽手柄（`⋮⋮`）与新增按钮（`+`）、块操作菜单（转换类型、复制块、删除、问 AI）、选中文本浮动格式条、Markdown 快捷输入。
   - 页面级体验：页面图标（Emoji）、封面图（内置渐变/本地图片/URL）、顶部页面标题（绑定 YAML Frontmatter `title`）、顶部属性栏（映射到 YAML Frontmatter）、面包屑路径、大纲目录（TOC）、全宽/标准宽度切换、双向链接与反向链接面板、`Ctrl+K` 全局快捷跳转与命令面板、多标签页/分屏阅读。
   - 丰富内容块：标题（H1–H3，支持大纲式折叠）、段落、无序/有序/嵌套列表、待办复选框（`- [ ]`）、折叠块（Toggle）、高亮提示框（Callout）、多列分栏（2–3 列）、语法高亮代码块（语言切换、文件名标题、行号、一键复制）、表格（增删行列与对齐）、KaTeX 数学公式（行内与块级）、Mermaid 图表（实时预览与编辑切换）、引用、分割线、图片（拖拽缩放与图注）、书签链接卡片（自动抓取网页标题/摘要/图标并离线持久化）、`[[双链]]` 笔记引用。
   - 数据库视图（Database）：支持对任意文件夹下的 `.md` 笔记（基于 YAML Frontmatter 属性）以 **表格视图（Table）** 和 **看板视图（Kanban）** 展示、筛选、排序、分组，并支持在笔记正文内通过 `/database` 嵌入实时视图；拖拽卡片或修改单元格会原子写回对应笔记的 Frontmatter。
3. **深度集成的笔记库 AI 助手**：
   - **行内写作 AI**：在编辑器中通过 `/ai` 或选中文本浮动条触发写稿、续写、润色、总结、翻译、代码解释与生成，流式展示预览并支持“替换 / 插入下方 / 放弃”。
   - **右侧 AI Agent 面板**：多轮对话、可指定上下文（当前文档 / `@某篇笔记` / `@目录` / `@MCP Resource` / 全库），支持 `/` 调用 MCP Prompts 模板；内置完整笔记库工具链（全文搜索、目录浏览、读笔记、新建笔记、局部/全文编辑、移动重命名含自动链接修正、更新标签与 Frontmatter 属性、跨库提取待办、查询反向链接），回答中的笔记引用可一键跳转。
   - **可控的安全审批**：只读工具默认自动执行；所有**修改/移动/删除笔记**操作与**外部 MCP 工具调用**默认弹出动作卡片与统一 Diff 预览（涉及多文件联动时展示多文件 Diff），经用户确认后执行（支持按单 Vault + 单工具设为“总是放行”或“禁用”）。
   - **自由模型配置**：支持任意 **OpenAI 兼容接口**（OpenAI / DeepSeek / OpenRouter / 硅基流动 / 本地 Ollama / LM Studio 等）与 **Anthropic (Claude)**，可配置多组全局模型档位并随时切换。
4. **完整标准 MCP 客户端能力**：
   - 支持本地 **`stdio`**（子进程命令启动）和远程 **Streamable HTTP**（自动回退兼容 **2024-11-05 HTTP+SSE**）。
   - 支持无鉴权、**静态 API Key / 自定义 Header**，以及完整的 **MCP OAuth 2.1 浏览器授权登录流**（用于 GitHub、Linear、Notion 等托管云端 MCP）。
   - 支持 **Tools**（统一注入 Agent 工具调用）、**Resources**（接入 `@` 上下文选择器与读取）与 **Prompts**（接入 AI 面板 `/` 快捷指令模板）。

### 2.2 非目标（Non-Goals）
- 不做云端账号体系、云同步服务、多人实时协作（CRDT）或公开网页发布托管。
- 不内置直接操作用户电脑其他代码仓库或任意本地 Shell 命令的内置工具（外部系统交互统一经由用户显式配置的 MCP Server 完成）。
- 不做完整 Notion 级跨库关联公式引擎（Relation / Rollup / Formula 函数语言 / 甘特图 / 团队权限系统）；数据库视图聚焦在“基于 `.md` Frontmatter 的表格与看板视图 + 筛选/排序/分组”。
- 首期不做 MCP **Sampling**（即不允许外部 MCP Server 反向驱动应用消耗用户 LLM Token，保持所有模型调用严格由用户发起）。
- 首期不做移动端（iOS/Android），聚焦桌面端（Windows 优先，架构兼容 macOS/Linux）。

### 2.3 反目标（Anti-Goals）
即使功能跑通，只要出现以下任一情况即视为失败：
- **锁死或污染用户 Markdown 文件**：把正文存成不可读的专有 JSON，或在用户笔记目录里塞满隐藏数据库文件污染 Git 仓库。
- **静默覆盖或破坏外部改动**：用户在 VS Code 或 Git 修改文件后，应用静默覆盖掉任意一方的改动，或仅打开阅读就改写磁盘文件，或保存时破坏原有代码块、表格或未知 Frontmatter 字段。
- **AI 失控操作**：AI 未经确认就悄悄改写、删除笔记或调用外部 MCP 接口，或在切换打开陌生文件夹时错误继承高风险自动放行权限。
- **编辑卡顿**：在中长篇技术笔记（数千字 + 多代码块）中输入打字掉帧，或启动缓慢。

---

## 3. 约束与环境现状

- **用户本机实测环境**（Windows x64）：
  - `Node.js v24.20.0`（PowerShell 脚本执行策略限制 `.ps1` shim，构建与脚本命令应使用 `npm.cmd`/`npx.cmd` 或 `node`）
  - `Rust 1.99.1` / `Cargo 1.99.1`，已安装 `x86_64-pc-windows-msvc` 目标
  - `Visual Studio 2022 BuildTools`（含 `VC` MSVC C++ 链接工具链）已安装
  - `WebView2 Runtime` 已安装
  - `Git 2.56.0`、`Python 3.11.9` 已安装
- **数据纯净度与多 Vault 隔离约束（我的设计决定）**：
  - **笔记目录（Vault）保持绝对纯净**：仅存放用户自己的 `.md` 文件和图片资源目录（默认根目录 `assets/`），不写入任何隐藏数据库或配置目录。
  - **全局 AppData 作用域**（`%APPDATA%/mynotion/global/`）：LLM Provider 档位、MCP Server 定义与 OAuth 令牌、全局界面偏好、最近打开的 Vault 列表。切换 Vault 时无需重复配置模型与 MCP，已连接的全局 MCP Server 保持在线。
  - **单 Vault AppData 作用域**（`%APPDATA%/mynotion/vaults/<vault-path-hash>/`）：SQLite 全文与属性索引库、文件夹级数据库视图 Schema、AI 对话历史、大纲标题折叠状态、**单工具“自动放行”审批策略**（确保打开陌生仓库作为 Vault 时不会继承自动放行权限）。
- **安全边界约束**：
  - 所有笔记库文件操作在 Rust 后端强制路径规范化（canonicalize）并校验位于当前 Vault 根目录内，禁止路径穿越。
  - LLM API Key、MCP 敏感 Header/Env 与 OAuth 令牌由 Rust 后端存入系统凭据管理器（Windows Credential Manager，异常时降级至受保护的本机 AppData 存储），绝不写入笔记目录。
  - 书签元数据抓取强制 SSRF 防护（拒绝 `127.0.0.0/8`、`::1`、RFC1918 内网与链路本地地址、仅允许 `http/https`、限制重定向次数/超时与最大读取字节）。

---

## 4. 方案对比与选型（Approaches）

针对“本地运行 + 丰富 Notion 编辑器 + AI Agent + MCP”的需求，评估了三种实际可行的技术路线：

| 方案 | 形态与核心栈 | 主要优势 | 主要取舍 |
|---|---|---|---|
| **方案一：本地 Web 应用** | Node 本地服务 + React/Tiptap 前端，浏览器或 PWA 独立窗口打开 | 前后端统一 TypeScript；开发与调试迭代最快；官方 TS MCP SDK 零阻力接入 | 依赖本地服务与浏览器窗口，非开箱即用的独立 `.exe` |
| **方案二：Electron 桌面端** | Electron Node 主进程 + React/Tiptap 前端 | 原生桌面窗口手感 + 全栈 TypeScript 生态 | 内存占用较高（200MB+），安装包大，打包与原生模块维护偏重 |
| **方案三：Tauri v2 轻量桌面端**（**用户已选定**） | Rust 后端 + WebView2 + React/TypeScript/Tiptap 前端 | 安装包小、内存占用低、启动快、纯原生轻量桌面体验，且用户本机已配好 Rust + MSVC 工具链 | 需维护 Rust + TypeScript 双栈；Rust 侧需承担完整 MCP（含 OAuth 2.1）与 LLM 流式代理，编译迭代节奏比纯 TS 略慢 |

**用户决定**：采用 **方案三（Tauri v2 轻量桌面端）**，优先追求轻量原生的本地桌面软件体验。

---

## 5. 架构与核心设计

### 5.1 Rust 后端与 TypeScript 前端职责划分（我的架构决定）

为充分发挥 Tauri v2 的轻量与原生优势，同时避免在 Rust 与 TypeScript 之间重复维护复杂逻辑，采用以下清晰边界：

```
┌──────────────────────────────────────────────────────────────────────┐
│                 Frontend (WebView2 · React + TypeScript)             │
│                                                                      │
│  ┌──────────────────────┐  ┌─────────────────┐  ┌─────────────────┐  │
│  │ Notion Block Editor  │  │ Database Views  │  │ AI Agent UI &   │  │
│  │ (Tiptap/ProseMirror) │  │ (Table/Kanban)  │  │ Loop Control    │  │
│  │ + MD/FM Serializer   │  └─────────────────┘  │ + Diff Approval │  │
│  └──────────────────────┘                       │ + @Res /Prompts │  │
│                                                 └─────────────────┘  │
└──────────────────────────┬───────────────────────────┬───────────────┘
                           │ Tauri Commands & Channels │
┌──────────────────────────▼───────────────────────────▼───────────────┐
│                    Backend (Rust · Tauri v2 Core)                    │
│                                                                      │
│  ┌──────────────────┐  ┌───────────────────┐  ┌───────────────────┐  │
│  │ Vault FS & Watch │  │ SQLite + FTS5     │  │ MCP Host Manager  │  │
│  │ - Atomic R/W     │  │ - Notes/FM Index  │  │ - stdio procs     │  │
│  │ - Path Sandbox   │  │ - Backlinks/Tasks │  │ - Streamable HTTP │  │
│  │ - Assets & Links │  │ - Folder DB Views │  │   + legacy SSE    │  │
│  │ - OpenGraph Fetch│  │ - Chat & Settings │  │ - OAuth 2.1 PKCE  │  │
│  └──────────────────┘  └───────────────────┘  │ - Tools/Res/Prmpt │  │
│  ┌──────────────────────────────────────────┐ └───────────────────┘  │
│  │ LLM Streaming Proxy (reqwest SSE:        │ ┌───────────────────┐  │
│  │ OpenAI-compatible & Anthropic APIs)      │ │ OS Secret Store   │  │
│  └──────────────────────────────────────────┘ └───────────────────┘  │
└──────────────────────────────────────────────────────────────────────┘
```

- **Rust 后端负责（系统能力、持久化、无 CORS 通信、进程与 OAuth 管理）**：
  1. **Vault 文件系统、资产与链接事务**：打开/切换文件夹、原子读写（写临时文件再重命名）、路径沙箱校验、根目录 `assets/` 图片保存、笔记移动/重命名时的跨文件链接与相对资源路径事务更新、`notify` 文件变更监听（防抖 + 写入哈希去重）。
  2. **网页书签元数据抓取**：提供带 SSRF 防护、最多 3 次重定向、5 秒超时、256KB 上限的 OpenGraph 抓取命令；离线或失败时优雅降级返回基础 URL 信息。
  3. **本地索引与存储（SQLite + FTS5）**：
     - 解析并索引每篇 `.md` 的路径、标题（Frontmatter `title` / H1 / 文件名回退）、YAML Frontmatter、标签、大纲标题、外链 `[[wikilinks]]`、待办项（`- [ ]` / `- [x]`）和正文全文（FTS5）。
     - 提供毫秒级全文检索、反向链接查询、跨库任务汇总和数据库筛选/排序查询。
     - 分别维护全局配置库与单 Vault 数据库（索引、文件夹视图 Schema、对话历史、单工具审批策略）。
  4. **完整 MCP 客户端管理器**：
     - 生命周期管理：本地 `stdio` 子进程启动/保活/退出清理；远程 **Streamable HTTP**（MCP 2025-03-26）并自动兼容 **2024-11-05 HTTP+SSE**。
     - **OAuth 2.1 子系统**：实现 RFC 9728 受保护资源元数据发现、RFC 8414 授权服务器元数据发现、动态客户端注册（RFC 7591，并支持手动填 `client_id` 回退）、PKCE（S256）、拉起系统默认浏览器完成登录、本机临时回环端口（`127.0.0.1:<ephemeral_port>`）接收授权回调、Access/Refresh Token 存入系统凭据管理器并自动续期。
     - 完整协议能力：`initialize` / `notifications/initialized`、`tools/list` & `tools/call`、`resources/list` & `resources/templates/list` & `resources/read`、`prompts/list` & `prompts/get`。
  5. **LLM 流式代理与凭据隔离**：
     - Rust 侧直接发起 HTTPS SSE 请求至 OpenAI 兼容接口和 Anthropic 接口，彻底规避 WebView CORS 限制并将 API Key 隔离在后端；流式事件（文本增量、思考增量、工具调用增量、Token 用量、结束/错误）经 Tauri Channel 实时推送前端。
- **TypeScript 前端负责（编辑器体验、视图渲染、Agent 状态机）**：
  1. **工作区 UI**：可折叠左侧文档树（支持文件夹嵌套、拖拽移动、手动重命名文件、收藏、图标显示、新建笔记/文件夹/数据库）、顶部多标签页与分屏视图、右侧可折叠 AI 面板、大纲/反链侧栏、`Ctrl+K` 快捷命令面板、深浅色类 Notion 主题。
  2. **Tiptap 块编辑器与 Markdown 双向转换**：负责所有 Notion 块交互、斜杠菜单、块拖拽、格式浮条、Markdown 快捷输入、大纲标题折叠以及编辑器文档树与 `.md` 文件的双向转换。
  3. **数据库视图**：Table 与 Kanban 交互渲染，查询 Rust 索引；改单元格或拖拽分组时原子更新对应 `.md` 的 Frontmatter。
  4. **AI Agent 编排与审批状态机**：组装对话上下文（笔记、`@MCP Resource`）与可用工具集（内置 Vault 工具 + 已启用 MCP Tools）、接入 `/` MCP Prompts、驱动流式输出、展示工具调用卡片与单/多文件 Diff 审批，并支持随时中止（Abort）与单次任务最大工具轮次保护（默认 15 步）。

---

### 5.2 笔记标题、标识、资产与双链规范

- **页面标题与文件名关系（用户已决定：方案 A — Frontmatter `title` 为准）**：
  - 页面显示标题以 YAML Frontmatter 的 `title` 字段为单一事实源（若外部创建的 `.md` 缺少 `title`，显示回退顺序为：首个 `# H1` → 文件名去掉 `.md`）。
  - 在编辑器顶部修改页面标题时，**仅更新 Frontmatter 的 `title` 字段，不重命名磁盘文件**，允许标题自由包含 `: / ?` 等编程常见符号且不干扰 Git 历史。
  - 新建笔记时，按初始标题生成文件系统安全的文件名（替换 Windows 非法字符 `: / \ ? * < > | "`，重名自动追加 `-2`、`-3`）。需要修改实际文件名或路径时，通过左侧目录树重命名/拖拽，或由 AI 调用 `move_or_rename_note`。
- **图片资产与移动/重命名联动（我的设计决定）**：
  - 所有粘贴或拖入的图片统一保存到 Vault 根目录的 `assets/`（命名如 `assets/<timestamp>-<short-hash>.<ext>`），在笔记中以标准相对路径引用（如 `assets/xxx.png` 或子目录中的 `../../assets/xxx.png`），保证 VS Code 与 GitHub 原生可见。
  - 当笔记被移动或重命名（无论通过侧边栏还是 AI 工具）时，自动执行事务更新：若目录层级变化则修正该笔记内部的 `assets/` 相对路径，并自动更新全库指向该笔记的入站 `[[wikilinks]]`；若由 AI 发起，审批卡片会列出所有受影响文件及多文件 Diff，执行前保存批量回滚快照；若其他受影响笔记在当前打开标签页中有未保存修改，则优先通过实时编辑器缓冲区同步更新或提示用户先保存。
- **`[[wikilink]]` 解析规则（我的设计决定）**：
  - 优先按相对路径或文件名 stem 匹配，其次按 Frontmatter `title`（大小写不敏感）匹配；输入 `[[` 自动补全时默认写入稳定的文件名 stem（同名冲突时写入相对路径 `dir/filename`），渲染时自动显示目标笔记最新的 Frontmatter `title`（若用户显式写了别名 `[[target|别名]]` 则显示别名）。

---

### 5.3 Markdown 兼容性、保存策略与扩展块规范（我的设计决定）

- **保存与往返策略**：
  - **自动保存模型**：采用 **800ms 防抖自动保存 + `Ctrl+S` / 切标签 / 关窗立即刷盘**，界面保留轻微“未保存/已保存”状态提示；**仅打开阅读而不编辑时绝不写盘**，避免无意义的 Git 变更。
  - **往返保真度**：采用语义级 AST 往返 + 未知 HTML/脚注 **Raw Block 无损保留** + **非破坏性 YAML Frontmatter 局部补丁**（保留原有未知字段与键顺序，只更新变更字段）。编辑后正文按规范 Markdown 序列化，不做重型 CST 局部字节级差量保留。
- **外部文件冲突保护**：
  - 每次读写记录文件哈希；文件监听器发现磁盘变化时：若编辑器无未保存改动则静默热重载并尽量保持滚动位置；若有未保存改动则在顶部弹出非阻塞冲突条（`[重新加载磁盘版本] / [保留当前版本] / [查看差异]`），绝不静默覆盖。
- **扩展块 `.md` 存储映射规范**：

| Notion 编辑器功能 | `.md` 文件存储方式 | 外部工具（VS Code / GitHub）兼容性 |
|---|---|---|
| 页面标题、图标、封面、标签、数据库属性、全宽设置 | 文件顶部 **YAML Frontmatter**（`title`, `icon`, `cover`, `tags`, `status`, `priority`, `fullWidth` 等） | 标准 Frontmatter，主流工具原生识别 |
| 标题、段落、加粗/斜体/删除线/行内代码/链接、列表、引用、表格、分割线、代码块 | 标准 **CommonMark + GFM**（代码块支持 ```` ```ts title="app.ts" ````） | 100% 标准兼容 |
| 折叠标题（H1–H3） | 标准 `#` / `##` / `###` 标题（大纲式折叠，折叠至下一个同级或更高级标题；折叠态仅存在 AppData UI 状态中） | 100% 标准 Markdown，零语法污染 |
| 待办事项（To-do） | GFM 任务列表 `- [ ]` / `- [x]` | 100% 标准兼容 |
| 高亮提示框（Callout） | GitHub / Obsidian 兼容语法 `> [!info\|tip\|warning\|danger\|note] 标题` | GitHub & Obsidian 原生渲染 |
| 折叠块（Toggle 容器） | 标准 HTML `<details><summary>标题</summary>...</details>` | GitHub & VS Code 原生折叠渲染 |
| 数学公式（Math） | 行内 `$...$`、块级 `$$...$$` | KaTeX / MathJax 通用语法 |
| Mermaid 图表 | 代码块 ```` ```mermaid ```` | GitHub & Obsidian 原生渲染 |
| 双向链接（Wikilink） | `[[filename]]` 或 `[[dir/filename\|显示文本]]` | Obsidian 等主流知识库通用 |
| 图片 | 相对路径 `![图注](assets/xxxx.png)`（带自定义宽度时用标准 `<img src="..." width="..." alt="...">`） | 标准 Markdown / HTML 渲染 |
| 书签链接卡片（Bookmark） | 围栏 YAML 块 ```` ```bookmark ````（记录 `url`, `title`, `description`, `favicon`） | 纯文本清晰可读，本地离线秒开 |
| 多列分栏（2–3 列） | 清晰可读的指令容器 `:::columns` / `:::column` ... `:::` | 纯文本降级时正文内容完整不丢 |
| 嵌入数据库视图（`/database`） | 围栏 YAML 块 ```` ```database ````（配置 `source`, `view`, `groupBy`, `columns`, `sort`, `filter`） | 随 `.md` 一起 Git 可移植 |
| 无法识别的自定义 HTML / 脚注等 | 保留为 Raw Block 原样写回，绝不静默丢弃 | 保证无损往返 |

---

### 5.4 数据库视图（Table & Kanban）工作机制（我的设计决定）

1. **两种入口与配置存放**：
   - **文件夹级视图**：任意左侧文件夹可一键切换“文档列表 / 表格视图 / 看板视图”，自动汇总该文件夹（可选含子目录）下的 `.md` 笔记。文件夹视图的列类型定义（如区分 `Text` 与 `Single-Select`）、选项配色、空看板泳道、列宽/顺序及默认筛选排序保存在**该 Vault 的 AppData SQLite** 中，确保 Vault 目录不产生多余元数据文件。
   - **正文内嵌块（Git 可移植）**：在任意笔记中输入 `/database` 插入 ```` ```database ```` 块，视图配置随 `.md` 文件一起保存，天然可随 Git 同步到其他机器。
2. **惰性写回原则**：
   - 新增列定义、修改选项颜色或新建空看板泳道时，**仅更新视图 Schema，绝不批量修改文件夹内已有 `.md` 文件**。
   - 只有当你实际编辑某行单元格或把某张卡片拖入新泳道时，才原子补丁该篇 `.md` 的 YAML Frontmatter（不动正文）并刷新索引。
   - 点击卡片/行标题即在编辑器打开该笔记正文。

---

### 5.5 AI 助手与 MCP 交互细节

1. **行内 AI（Inline AI）**：
   - 触发方式：选中文本后点击浮动栏“问 AI”，或在空行输入 `/ai`。
   - 能力：按指令写稿、续写、润色改写、精简/扩写、总结、中英互译、编写或解释代码块。
   - 体验：在光标下方展开轻量流式预览面板，提供 `[替换原文] / [插入下方] / [继续追问] / [放弃]`；确认写入后记为编辑器单次 Undo 步，支持 `Ctrl+Z` 一键撤回。
2. **右侧 AI Agent 面板**：
   - **上下文与模板**：可选“自动附带当前笔记”；输入框支持 `@` 引用其他笔记、文件夹或 **已连接 MCP Server 的 Resources**；支持 `/` 快速选用 **MCP Prompts**（含参数填表弹窗）。
   - **内置 Vault 工具集**：
     - 只读（默认自动放行）：`list_notes`、`search_notes`（FTS5 + Frontmatter 过滤）、`read_note`、`extract_tasks`（汇总未完成待办）、`get_backlinks`。
     - 写入（默认需确认 + Diff 预览）：`create_note`、`edit_note`（优先基于上下文片段精确替换，支持统一 Diff 预览与写前快照一键撤销）、`move_or_rename_note`（含联动双链/资产路径更新的多文件 Diff 预览）、`update_frontmatter`、`delete_note`（移入系统回收站，默认不物理硬删）。
   - **MCP 工具统一接入**：
     - 启用的 MCP Server 工具以 `mcp__<server>__<tool>` 命名空间注入同一套 Agent 工具集。
     - 默认所有 MCP 工具调用前展示“工具名 + 入参 JSON”审批卡片；用户可单次放行、拒绝，或按**当前 Vault** 将信任的只读工具设为“自动放行”。
3. **模型与 MCP 设置（含 JSON 凭据提取策略）**：
   - **模型设置（全局）**：支持多个 Provider 档位（`OpenAI Compatible` / `Anthropic`），配置名称、Base URL、API Key、Model ID、上下文与温度等，带“测试连接”按钮。
   - **MCP 设置（全局定义 + 单 Vault 启用/审批覆盖）**：
     - 提供可视化表单 + 原始 `{ "mcpServers": { ... } }` JSON 双向编辑。
     - **凭据提取策略（我的设计决定）**：允许直接粘贴标准 `mcpServers` JSON；保存时 Rust 自动识别敏感键（如 `Authorization`、`*TOKEN*`、`*KEY*`、`*SECRET*`、`*PASSWORD*` 或表单中标记为私密的字段），将明文值转存至系统凭据管理器，并在存储配置中替换为 `${secret:<id>}` 占位符，UI 中脱敏显示并支持在表单内安全修改。
     - 对需要 **OAuth 2.1** 的远程 MCP Server，在设置卡片直接提供 `[连接并授权登录]` / `[重新授权]` / `[退出登录]` 按钮与授权状态指示。

---

### 5.6 首次启动与日常工作流（我的设计决定）

- 首次启动未绑定笔记库时展示简洁引导页：
  - **打开已有本地文件夹**（直接接管现有 Markdown 文件夹并后台建索引）。
  - **新建笔记库**（创建文件夹并生成 2–3 篇展示所有 Notion 块、双链和数据库视图用法的示例笔记）。
- 最近打开的 Vault 列表支持一键切换。

---

## 6. 用户已决定项 vs 我先拍板的默认项 vs 留给构建者的细节

### 6.1 已明确由用户决定的部分
- **定位**：个人本地 Markdown 笔记工具，面向编程与开发相关记录与任务。
- **AI 与外部边界**：AI 聚焦笔记库内操作（写稿、整理、检索、处理笔记任务），外部接口操作通过接入 **MCP** 实现。
- **编辑器目标**：尽可能把 Notion 的核心编辑与组织功能放进编辑器中。
- **技术路线**：**方案三 — Tauri v2 轻量桌面端（Rust 后端 + React/TypeScript 前端）**。
- **MCP 能力范围（1.B）**：完整支持本地 `stdio` + 远程 Streamable HTTP / 兼容 SSE，含 **OAuth 2.1 浏览器登录流**，以及 **Tools + Resources + Prompts**。
- **标题与文件名关系（2.A）**：以 **YAML Frontmatter `title`** 作为页面标题，文件名保持稳定（创建时按标题生成安全文件名，支持手动重命名）。

### 6.2 我已先行拟定的默认设计项（请审阅时重点核对）
- **保存与往返**：800ms 防抖自动保存 + `Ctrl+S` 立即保存，仅打开阅读绝不写盘；语义级 Markdown 往返 + 未知 HTML/脚注 Raw Block 保留 + 非破坏性 YAML Frontmatter 补丁。
- **数据库视图与 Vault 纯净度**：聚焦 **Table 与 Kanban**；文件夹级视图配置存 AppData SQLite 保持笔记目录干净（需要 Git 同步时用正文 `/database` 块）；新增列或空泳道采用惰性写回，不批量改动 `.md` 文件。
- **多 Vault 作用域与 JSON 凭据保护**：模型档位与 MCP 定义全局复用，但索引、对话与“工具自动放行”策略按 Vault 隔离；粘贴标准 `mcpServers` JSON 时后端自动抽取敏感凭据进系统凭据库并替换为 `${secret:...}`。
- **资产与链接联动**：图片统一存 Vault 根目录 `assets/` 并用相对路径引用；移动/重命名笔记时自动更新相对图片路径和入站 `[[wikilinks]]`（AI 触发时展示多文件 Diff）。
- **书签卡片与折叠标题**：书签卡片由 Rust 端带 SSRF 防护抓取 OpenGraph 并以 ```` ```bookmark ```` 块持久化；H1–H3 折叠采用大纲式 UI 折叠保持标准 `#` 语法干净（与 `<details>` 折叠块区分）。
- **MCP Sampling 暂不做**：首期不开放外部 MCP Server 反向驱动模型调用，避免不可控的 Token 消耗。

### 6.3 留给实现计划与构建者的细节（Left to the Builder）
- 具体 Rust crate 选型（如 SQLite/notify/keyring/MCP 客户端采用 `rmcp` 还是自研轻量 JSON-RPC + OAuth 2.1 模块、日志框架）与前端具体包版本（Tailwind CSS、Radix/shadcn 组件、Tiptap 具体扩展包、Shiki vs Lowlight 高亮引擎、状态管理 Zustand 等）。
- 精确的 Tauri IPC 命令签名、Channel 事件协议、SQLite 表结构 DDL 与版本迁移细节。
- UI 具体配色色值、间距排版、快捷键映射细节与动效。
- 阶段化实施拆分与自动化测试策略（Rust 单元测试、Markdown 往返序列化测试、MCP 协议与 OAuth 模拟测试、前端组件/E2E 验证）。
