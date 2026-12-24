<div align="center">

# Visual Remote Diff

**在 VS Code 侧边栏中直观对比本地工作区与远端 SSH/SFTP 目录的源码差异**

只展示存在差异的文件并保留完整文件夹层级，点击即可在原生 Diff 编辑器中查看「左侧远端 ↔ 右侧本地」。

[![Version](https://img.shields.io/badge/version-0.2.2-blue.svg)](./package.json)
[![VS Code Engine](https://img.shields.io/badge/VS%20Code-%3E%3D1.95.0-007ACC.svg)](https://code.visualstudio.com/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9%2B-3178C6.svg?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Runtime Deps](https://img.shields.io/badge/runtime%20deps-ssh2%20only-2ea44f.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

[English](./README.md) | 简体中文

[为什么选择它](#为什么选择-visual-remote-diff) ·
[核心特性](#核心特性) ·
[安装](#安装) ·
[快速开始](#快速开始) ·
[配置参考](#配置参考) ·
[界面与操作](#界面与操作) ·
[原理与架构](#原理与架构) ·
[常见问题排查](#常见问题排查) ·
[安全与限制](#安全与限制) ·
[开发与构建](#开发与构建)

</div>

<p align="center">
  <img src="./docs/assets/demo.gif" alt="Visual Remote Diff 演示" width="840" />
</p>

---

## 为什么选择 Visual Remote Diff

当你在本地拥有完整的 IDE 工具链（Git、AI 编程助手、本地编译环境），同时需要将代码与远端 Linux/开发机保持对齐时，常见方案往往各有限制：

| 对比维度 | Visual Remote Diff | VS Code Remote - SSH | 传统 SFTP 同步扩展 |
| --- | --- | --- | --- |
| **工作环境** | 保留本地工作区与全部本地工具链 | 切换到远端窗口运行 | 保留本地工作区 |
| **全局差异概览** | 侧边栏专属差异树，仅展示差异文件与目录 | 无跨机对比视角 | 多为单文件上传/下载，缺乏全局树视图 |
| **对比方式** | 原生 Diff 编辑器（左侧远端 ↔ 右侧本地） | 仅查看远端文件 | 需逐个触发对比命令 |
| **同步控制** | 显式确认后按文件/目录上传或下载 | 直接在远端编辑 | 常见保存自动覆盖，误操作风险较高 |
| **配置迁移** | 直接复用现有 `.vscode/sftp.json`（含 `profiles`） | 依赖 `~/.ssh/config` | 使用 `sftp.json` |

---

## 核心特性

- **专属侧边栏差异树**：以工作区文件夹为根节点默认展开，子目录首次加载默认折叠并记住后续展开状态；悬停节点即可查看差异统计、文件大小与修改时间。
- **原生 Diff 与远端视角**：固定「左侧远端（只读虚拟文档 `/<relPath>`）、右侧本地」布局，单侧存在的文件以空文档对比，文件名使用资源管理器同款文件图标与 Git 装饰色。
- **高性能分级比对**：大小与 `mtime` 接近时快速跳过，必要时通过流式 SHA-256 校验内容；支持忽略 CRLF / LF 换行符差异，且前 8 KB 含 NUL 字节的二进制文件不会被误判。
- **实时增量更新**：首次扫描后监听本地文件变化，合并事件突发，只复核发生变化的路径（每个路径一次远端 `stat`，哈希按大小 + `mtime` 缓存），并且只刷新受影响的树节点与装饰色——保存文件后面板原地更新，不再触发全量扫描。大规模变更（如 `git checkout`）自动退化为一次全量扫描；窗口重新获得焦点时只复核当前差异文件。可选的远端低频巡检（默认关闭）可以发现远端新增或删除的文件。
- **开箱兼容 `sftp.json`**：直接读取常见 SFTP 扩展的配置文件，支持 JSONC 注释与尾随逗号、`profiles` 多环境切换，无配置文件时也可完全通过 VS Code 设置工作。
- **安全可控的双向同步**：支持单文件与文件夹递归上传/下载（保留时间戳、支持进度取消），并支持对仅远端文件显式确认删除；同步或删除完成后直接在内存中移除对应节点，无需全量重扫。
- **内置远程 SSH 终端**：点击项目根目录右侧的终端图标（或运行 `Remote Diff: 打开远程终端`）即可打开交互式 `xterm-256color` 远程终端。终端使用独立 SSH 连接，复用 `sftp.json`/设置中的认证与主机密钥指纹校验，连接后自动 `cd` 进入远端根目录，支持 UTF-8 跨块解码与窗口尺寸同步，修改配置不会断开已打开的终端。
- **极简依赖与稳健连接**：运行时仅依赖 `ssh2`（Glob 与 JSONC 解析器均自研无外部依赖），内置懒连接、断线自动重连、15 秒 SSH Keepalive 与 60 秒 SFTP 操作超时保护。

---

## 安装

### 方式一：下载预构建 VSIX（推荐）

从 [GitHub Releases](https://github.com/cat-zzz/visual-remote-diff/releases) 下载最新的 `visual-remote-diff-<version>.vsix`（无需 Node.js）：

- **图形界面**：在 VS Code 扩展面板右上角 `...` 菜单中选择 **从 VSIX 安装...（Install from VSIX...）**，选中下载的 `.vsix` 文件。
- **命令行**：
  ```bash
  code --install-extension visual-remote-diff-0.2.2.vsix
  ```

### 方式二：从源码构建并安装

需要 **VS Code `^1.95.0`** 与 **Node.js `20+`**：

```bash
git clone https://github.com/cat-zzz/visual-remote-diff.git
cd visual-remote-diff
npm install
npm run package
# 生成：build/<YYYYMMDD>/visual-remote-diff-0.2.2.vsix
code --install-extension build/<YYYYMMDD>/visual-remote-diff-0.2.2.vsix
```

---

## 快速开始

1. 在 VS Code 中打开需要对比的本地项目文件夹。
2. 在工作区根目录创建 `.vscode/sftp.json`（若已有其他 SFTP 扩展的配置文件可直接复用）：

   ```jsonc
   {
     // 支持 // 与 /* */ 注释以及尾随逗号
     "host": "192.168.1.10",
     "port": 22,
     "username": "dev",
     "privateKeyPath": "~/.ssh/id_ed25519",
     "remotePath": "/home/dev/my-project",
     "ignore": ["**/*.log"]
   }
   ```

   - 使用密码认证时，可将 `privateKeyPath` 替换为 `"password": "..."`（同时支持 `keyboard-interactive`）。
   - 使用 SSH Agent 时，可省略密钥与密码字段（类 Unix 系统自动读取 `SSH_AUTH_SOCK`，Windows 可显式填写 `"agent"`，详见[常见问题排查](#常见问题排查)）。

   <details>
   <summary>多环境 <code>profiles</code> 配置示例（点击展开）</summary>

   ```jsonc
   {
     "port": 22,
     "username": "dev",
     "privateKeyPath": "~/.ssh/id_ed25519",
     "defaultProfile": "staging",
     "profiles": {
       "staging": {
         "host": "10.0.1.20",
         "remotePath": "/srv/staging/my-project"
       },
       "production": {
         "host": "10.0.2.30",
         "remotePath": "/srv/prod/my-project",
         "hostFingerprint": "SHA256:xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"
       }
     }
   }
   ```

   > 运行时会以顶层字段为基底，再用选中的 `profile` 字段覆盖；可通过设置 `visualRemoteDiff.profile` 切换环境。

   </details>

3. 点击活动栏中的 **Remote Diff** 图标（默认激活后 300ms 自动执行一次扫描，之后根据本地文件变化实时更新），或点击视图标题栏的刷新按钮 / 运行命令 `Remote Diff: 刷新差异`。
4. 展开侧边栏目录树，单击任意有差异的文件即可在原生 Diff 编辑器中查看对比。

> [!TIP]
> 如果工作区尚未创建配置文件，可点击视图欢迎页的 **打开 / 创建配置** 自动生成 `.vscode/sftp.json` 模板；也可以完全不建配置文件，直接在 VS Code 设置中配置 `visualRemoteDiff.connection.*`。

---

## 配置参考

### `sftp.json` 配置文件

未指定 `visualRemoteDiff.sftpJsonPath` 时，扩展会按以下顺序相对工作区根目录查找配置文件：

1. `.vscode/sftp.json`
2. `sftp.json`
3. `.sftp.json`
4. `.vscode/sftp.jsonc`
5. `sftp.jsonc`

#### 支持的字段

| 字段 | 必填 | 默认值 | 说明 |
| --- | :---: | --- | --- |
| `host` | 是 | — | SSH 主机名或 IP |
| `port` | 否 | `22` | SSH 端口（1–65535） |
| `username` | 是 | — | SSH 登录用户名 |
| `password` | 否 | — | 登录密码（支持普通密码及 `keyboard-interactive`） |
| `privateKeyPath` | 否 | — | 私钥路径，支持 `~`；相对路径优先按工作区根目录解析，其次按配置文件所在目录解析 |
| `passphrase` | 否 | — | 加密私钥的解锁口令 |
| `remotePath` | 否 | `""` | 远端根目录；留空或 `~` 表示登录用户主目录，支持 `~/xxx` |
| `ignore` | 否 | `[]` | 额外忽略规则（glob 数组） |
| `profiles` / `defaultProfile` | 否 | — | 多环境配置映射及默认环境名；可通过 `visualRemoteDiff.profile` 覆盖选择 |
| `hostFingerprint` | 否 | — | 期望主机密钥指纹（`SHA256:...` 或 `MD5:...`） |
| `agent` | 否 | — | SSH Agent socket 或管道路径 |

其他 SFTP 扩展常用字段（如 `name`、`watcher`、`uploadOnSave`、`syncOption`）会被安全忽略，不会影响使用。

#### 配置优先级

- **连接字段**：`sftp.json` 中的非空字段优先；缺失字段自动回退到对应的 `visualRemoteDiff.connection.*`（以及 `visualRemoteDiff.hostFingerprint`）设置；两者均未设置时使用默认值。
- **忽略规则**：按 `内置默认规则（useDefaultIgnores 开启时）` → `sftp.json 中的 ignore` → `visualRemoteDiff.ignore` 的顺序合并，后出现的 `!` 反忽略规则可覆盖前面的规则。

---

### 扩展设置

所有设置均位于 `visualRemoteDiff.*` 命名空间下，核心常用设置如下：

| 设置项 | 默认值 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `visualRemoteDiff.sftpJsonPath` | `""` | `resource` | 自定义配置文件路径（支持 `~`、工作区相对路径或绝对路径）；留空按默认顺序查找 |
| `visualRemoteDiff.profile` | `""` | `resource` | 使用 `sftp.json` 中 `profiles` 下的指定环境；留空依次取 `defaultProfile` 或首个 profile |
| `visualRemoteDiff.workspaceFolder` | `""` | `window` | 多根工作区中指定用于比对的文件夹名或路径；留空优先选择含 `sftp.json` 的文件夹，否则取第一个 |
| `visualRemoteDiff.hostFingerprint` | `""` | `resource` | 期望的远端主机密钥指纹（如 `SHA256:xxxx` 或 `MD5:xx:xx...`）；留空接受任意密钥并在日志输出指纹 |
| `visualRemoteDiff.connectTimeoutMs` | `15000` | `resource` | SSH 连接超时毫秒数（范围 `1000`–`600000`） |
| `visualRemoteDiff.ignore` | `[]` | `resource` | 附加忽略规则（glob 数组），支持 `!` 取消内置或前置规则 |
| `visualRemoteDiff.useDefaultIgnores` | `true` | `resource` | 是否启用内置默认忽略目录列表 |
| `visualRemoteDiff.concurrency` | `6` | `resource` | 远端目录递归扫描并发数（`1`–`32`） |
| `visualRemoteDiff.compareConcurrency` | `4` | `resource` | 同名文件内容比对并发数（`1`–`32`） |
| `visualRemoteDiff.ignoreLineEndings` | `true` | `resource` | 比对时忽略 CRLF 与 LF 换行符差异（自动跳过二进制文件） |
| `visualRemoteDiff.fastFilter` | `true` | `resource` | 大小相同且 `mtime` 相差 ≤ 2 秒时跳过 SHA-256 内容哈希 |
| `visualRemoteDiff.maxCompareFileSizeMB` | `16` | `resource` | 超过该大小（MB）的文件只比对大小与 `mtime`，不读取内容计算哈希；`0` 表示不限制 |
| `visualRemoteDiff.followDirectorySymlinks` | `false` | `resource` | 是否跟随指向目录的符号链接（已内置 `realpath` 防环，仍建议慎用） |
| `visualRemoteDiff.autoRefresh` | `true` | `window` | 扩展激活后执行一次扫描（实时监听在本次扫描后启动） |
| `visualRemoteDiff.watch.enabled` | `true` | `window` | 监听本地文件变化并增量刷新差异树 |
| `visualRemoteDiff.watch.debounceMs` | `300` | `window` | 合并文件事件的静默窗口（毫秒），之后只复核变化的路径 |
| `visualRemoteDiff.watch.focusRevalidate` | `true` | `window` | 窗口重新获得焦点时，仅复核当前存在差异的文件 |
| `visualRemoteDiff.watch.remoteSweep.enabled` | `false` | `window` | 周期性巡检远端元数据，发现远端新增、修改或删除的文件 |
| `visualRemoteDiff.watch.remoteSweep.mode` | `metadata` | `window` | `metadata` 列出每个远端目录（可发现内容修改）；`structure` 只 stat 目录、仅列出 mtime 变化的目录（更省流量，只能发现增删） |
| `visualRemoteDiff.watch.remoteSweep.intervalMs` | `600000` | `window` | 远端巡检基础间隔；无变化时指数退避至最长 30 分钟 |
| `visualRemoteDiff.watch.remoteSweep.maxIndexEntries` | `200000` | `window` | 巡检元数据索引超过该条目数时自动禁用巡检 |

<details>
<summary>无 <code>sftp.json</code> 时的回退连接设置（<code>visualRemoteDiff.connection.*</code>，共 8 项）</summary>

| 设置项 | 默认值 | 作用域 | 说明 |
| --- | --- | --- | --- |
| `visualRemoteDiff.connection.host` | `""` | `resource` | 回退 SSH 主机名或 IP（仅在无 `sftp.json` 或字段缺失时生效） |
| `visualRemoteDiff.connection.port` | `22` | `resource` | 回退 SSH 端口 |
| `visualRemoteDiff.connection.username` | `""` | `resource` | 回退 SSH 用户名 |
| `visualRemoteDiff.connection.password` | `""` | `resource` | 回退 SSH 密码（VS Code 设置以明文保存，建议改用私钥或 SSH Agent） |
| `visualRemoteDiff.connection.privateKeyPath` | `""` | `resource` | 回退私钥路径，支持 `~` 与工作区相对路径 |
| `visualRemoteDiff.connection.passphrase` | `""` | `resource` | 回退私钥口令 |
| `visualRemoteDiff.connection.remotePath` | `""` | `resource` | 回退远端根目录；留空表示主目录，支持 `~/` |
| `visualRemoteDiff.connection.agent` | `""` | `resource` | 回退 SSH Agent socket 或管道路径；未提供密码和私钥时自动使用 `SSH_AUTH_SOCK` |

</details>

---

### 忽略规则

忽略规则同时作用于本地与远端扫描阶段，匹配对象为统一使用 `/` 分隔的相对路径：

- **无 `/` 的模式**（如 `node_modules`、`*.log`、`.git`）：在任意目录层级匹配同名文件或目录。
- **含 `/` 的模式**（如 `src/**/*.map`）：从工作区/远端根目录起按路径匹配；支持 `*`、`?`、`**`、`{a,b}`、`[abc]`、`[!abc]`。
- **仅目录模式**：以 `/` 结尾（如 `build/`）只匹配目录及其子孙路径，不会误忽略名为 `build` 的普通文件。
- **反忽略与注释**：以 `!` 开头表示取消忽略，按规则顺序后者覆盖前者（例如 `["*.log", "!keep.log"]`）；空行与 `#` 开头行会被忽略。

<details>
<summary>查看内置的 29 条默认忽略规则（<code>DEFAULT_IGNORE_PATTERNS</code>）</summary>

```text
.git .svn .hg .vs .idea .vscode .claude .codex .cursor
node_modules bower_components __pycache__ .pytest_cache
.mypy_cache .ruff_cache .cache
build dist out debug release install
third_party third-party 3rdparty 3rd_party vendor target
.DS_Store
```

如需比对默认忽略列表中的目录（例如 `install/`），可在配置中添加 `"!install"`，或将 `visualRemoteDiff.useDefaultIgnores` 设为 `false`。

</details>

---

## 界面与操作

### 差异状态说明

| 状态 | 树节点标签与装饰色 | Diff 编辑器（左 ↔ 右） | 支持的快捷操作 |
| --- | --- | --- | --- |
| **已修改 (`modified`)** | Git 修改色 | 左侧远端文件 ↔ 右侧本地文件 | 打开差异、上传到远端、下载到本地、复制远端路径、打开本地文件 |
| **仅本地 (`localOnly`)** | Git 新增色 | 左侧空文件 ↔ 右侧本地文件 | 打开差异、上传到远端、打开本地文件 |
| **仅远端 (`remoteOnly`)** | Git 删除色 | 左侧远端文件 ↔ 右侧空文件 | 打开差异、下载到本地、删除远端、复制远端路径 |

> [!NOTE]
> Diff 编辑器调用 `vscode.diff` 并沿用 VS Code 原生对比布局设置，不会强制覆盖你的并排或内联视图偏好。远端文本采用只读虚拟文档协议 `vrd-remote:` 提供，并配有 64 MB 内存 LRU 缓存。

### 文件与目录操作

- **单击文件**：打开原生 Diff 编辑器；当远端文件大于 50 MB 时提示下载到本地后查看；当检测到前 8 KB 含 NUL 字节的二进制文件时，不展示乱码文本 Diff，而是直接提供上传/下载操作。
- **文件行内/右键菜单**：
  - **上传到远端**（自动递归创建远端父目录，并尽力同步本地 `mtime`）
  - **下载到本地**（支持进度取消，自动创建本地父目录，并尽力同步远端 `mtime`）
  - **删除远端文件**（仅适用于本地已删除的`仅远端`文件；会先弹出确认，确认后删除服务器上的对应文件）
  - **复制远端路径**（适用于`已修改`和`仅远端`文件；`仅本地`文件无远端路径）
  - **打开本地文件**（适用于`已修改`和`仅本地`文件）
- **文件夹（含项目根目录）行内菜单**：提供递归**上传到远端**与**下载到本地**（并发度为 4，带进度与取消；若部分文件失败会弹窗展示前 5 条错误并支持一键打开日志）。**项目根目录**在「上传到远端」左侧还提供**打开远程终端**图标，可直接在远端根目录打开交互式 SSH 终端。
- **操作确认与「不再提示」**：上传、下载与删除共用同一套确认策略；点击 **上传且不再提示 / 下载且不再提示 / 删除且不再提示** 中任一按钮后，当前 VS Code 窗口内将跳过后续所有上传、下载与删除的确认提示；重载或新建窗口后会恢复提示。
- **状态栏与配置感知**：右下角状态栏实时显示差异数量与分类统计，点击即可刷新；修改 `visualRemoteDiff.*` 设置或工作区内的 `sftp.json` / `sftp.jsonc` 后，会取消过时扫描并提示重新刷新，但不会关闭已打开的远程终端。

### 命令面板

| 命令标题 | 命令 ID | 说明 |
| --- | --- | --- |
| `Remote Diff: 刷新差异` | `visualRemoteDiff.refresh` | 重新解析配置并扫描比对本地与远端 |
| `Remote Diff: 打开连接配置` | `visualRemoteDiff.openConfig` | 打开现有配置文件，不存在时在 `.vscode/sftp.json` 创建模板 |
| `Remote Diff: 打开远程终端` | `visualRemoteDiff.openRemoteTerminal` | 在已解析的远端根目录中打开交互式 SSH 终端 |
| `Remote Diff: 显示日志` | `visualRemoteDiff.showOutput` | 打开 **Remote Diff** 输出面板查看指纹、扫描耗时与错误详情 |
| `Remote Diff: 取消扫描` | `visualRemoteDiff.cancel` | 中断当前正在进行的目录扫描或内容比对 |

---

## 原理与架构

### 差异判定流程

```mermaid
flowchart TD
    A["并发递归扫描本地与远端（同步应用忽略规则）"] --> B{"路径是否存在于两侧?"}
    B -- "仅本地" --> L["标记为 localOnly"]
    B -- "仅远端" --> R["标记为 remoteOnly"]
    B -- "两侧均存在" --> S{"文件大小是否相等?"}
    S -- "相等" --> FF{"开启 fastFilter 且 mtime 差 ≤ 2s?"}
    FF -- "是" --> EQ1["视为一致（不展示）"]
    FF -- "否" --> Z{"文件大小是否为 0?"}
    Z -- "是" --> EQ1
    Z -- "否" --> LIM1{"超过 maxCompareFileSizeMB?"}
    LIM1 -- "是" --> MT{"mtime 差 ≤ 2s?"}
    MT -- "是" --> EQ1
    MT -- "否" --> M["标记为 modified"]
    LIM1 -- "否" --> H1["流式计算两侧 SHA-256（纯文本按配置剥离 CR）"]
    H1 -- "哈希相同" --> EQ1
    H1 -- "哈希不同" --> M
    S -- "不相等" --> LE{"开启 ignoreLineEndings 且未超大小限制?"}
    LE -- "否" --> M
    LE -- "是" --> H2["去除 CR 后计算两侧 SHA-256（二进制跳过剥离）"]
    H2 -- "哈希相同" --> EQ2["视为一致（仅换行符差异）"]
    H2 -- "哈希不同" --> M
```

> 上传、下载或删除远端文件完成后，控制器会直接从内存结果中移除对应路径并刷新树视图与状态栏，同时使远端虚拟文档缓存失效，**不会触发重新全量扫描**。

<details>
<summary>查看项目源码目录结构</summary>

```text
visual-remote-diff/
├─ src/
│  ├─ extension.ts           # 扩展激活入口、命令注册、配置与文件监听
│  ├─ controller.ts          # 会话管理、扫描调度、Diff 打开、文件/目录同步与 64 MB 缓存
│  ├─ scanner.ts             # 本地/远端并发扫描、符号链接处理与分级差异判定
│  ├─ diffIndex.ts           # 内存差异索引、单路径复核与哈希缓存
│  ├─ fileWatcher.ts         # 防抖本地监听（忽略规则、自写抑制、风暴退化）
│  ├─ remoteSweep.ts         # 带预算的远端元数据巡检（T2）：基线索引、续跑游标、退避
│  ├─ ssh/remoteClient.ts    # 共用 SSH 握手（connectSshClient）与 ssh2 SFTP 封装：懒连接、指纹校验、分块读写与流式哈希
│  ├─ ssh/remoteTerminal.ts  # 基于独立 ssh2 PTY 连接的 vscode.Pseudoterminal 交互式终端
│  ├─ config.ts              # 多候选配置文件发现、profiles 合并与回退配置解析
│  ├─ glob.ts                # 零依赖 .gitignore 风格 Glob 匹配器
│  ├─ jsonc.ts               # 零依赖 JSONC（注释与尾随逗号）解析器
│  ├─ tree.ts & treeModel.ts # 侧边栏树视图、Git 装饰色、目录聚合统计与排序
│  ├─ contentProvider.ts     # vrd-remote: 只读虚拟文档与空白占位文档提供器
│  ├─ confirm.ts             # 窗口级内存上传/下载/删除确认策略
│  └─ types.ts & util.ts     # 核心类型定义、并发控制、二进制检测与日志封装
├─ scripts/                  # 按日期分目录编译与 VSIX 打包脚本
├─ test/                     # 单元测试（glob/jsonc/treeModel/confirm/i18n/scanner/diffIndex/treePatch/remoteSweep/remoteTerminal）与可选 SFTP 集成测试
└─ media/                    # 活动栏视图 SVG 图标
```

</details>

---

## 常见问题排查

<details>
<summary><b>文件在本地或远端已修改，但没有出现在差异树中？</b></summary>

1. **检查忽略规则**：确认目标路径是否命中 `DEFAULT_IGNORE_PATTERNS`（如 `build`、`dist`、`install`）或自定义 `ignore`；如需保留请添加反忽略规则（如 `"!install"`）。
2. **检查 `fastFilter`**：当文件大小完全相同且双方 `mtime` 相差 ≤ 2 秒时，扩展会跳过 SHA-256 内容比对。如需每次强制校验文件内容，可将 `visualRemoteDiff.fastFilter` 设为 `false`。
3. **检查大文件阈值**：超过 `visualRemoteDiff.maxCompareFileSizeMB`（默认 `16` MB）的文件默认只按大小和 `mtime` 判断，设为 `0` 可解除限制。

</details>

<details>
<summary><b>Windows 下如何使用 OpenSSH Agent 认证？</b></summary>

Windows 默认没有类 Unix 系统上的 `SSH_AUTH_SOCK` 环境变量。如使用系统自带的 OpenSSH Authentication Agent，可在 `sftp.json` 或 `visualRemoteDiff.connection.agent` 中显式配置命名管道路径：

```json
{
  "host": "192.168.1.10",
  "username": "dev",
  "agent": "\\\\.\\pipe\\openssh-ssh-agent",
  "remotePath": "/home/dev/my-project"
}
```

</details>

<details>
<summary><b>连接失败或提示主机密钥指纹不匹配怎么办？</b></summary>

1. 运行命令 `Remote Diff: 显示日志` 打开 **输出 → Remote Diff** 面板查看完整连接错误堆栈。
2. 每次握手都会在日志中打印远端实际指纹（例如 `远端主机密钥指纹：SHA256:...`）。若开启了 `hostFingerprint` 校验并确认主机可信，可将该指纹更新到配置中。

</details>

<details>
<summary><b>大型项目扫描较慢如何优化？</b></summary>

- 将构建产物、日志、数据集目录加入 `ignore`（如 `"logs/"`、`"data/"`），从源头减少 `readdir` 次数。
- 保持 `visualRemoteDiff.fastFilter` 为 `true`，避免对未修改文件重复拉取计算哈希。
- 根据服务器性能与网络带宽适当调高 `visualRemoteDiff.concurrency`（默认 `6`）与 `visualRemoteDiff.compareConcurrency`（默认 `4`）。

</details>

<details>
<summary><b>为什么点击文件后提示无法在编辑器中对比？</b></summary>

- **二进制文件**：扩展会读取前 8 KB 检测是否包含 `NUL`（`0x00`）字节；若判定为二进制文件，会跳过文本 Diff 并直接提供上传/下载弹窗。
- **超大远端文件**：远端文件大于 `50 MB` 时不会加载进文本编辑器，弹窗会提供下载到本地的选项。

</details>

---

## 安全与限制

### 安全说明

> [!WARNING]
> 若配置中存在明文 `password` 或 `passphrase`，它们会保存在工作区 `.vscode/sftp.json` 或 VS Code 设置中。**请务必将 `.vscode/sftp.json` 加入 `.gitignore`**，并优先使用无密码私钥或 SSH Agent 认证。

- **主机密钥指纹校验**：每次建立 SSH 连接都会将远端主机的 `SHA256:...` 指纹输出到 **输出 → Remote Diff** 日志；配置 `hostFingerprint` 后将执行严格比对（支持 `SHA256:` 与 `MD5:`），不匹配直接拒绝连接。
- **远端路径安全过滤**：扫描远端目录时会自动跳过 `.`、`..` 及包含 `/`、`\` 或 `\0` 的异常条目名，防止路径穿越或跨平台路径映射异常。
- **非受信任工作区支持**：`package.json` 已声明 `untrustedWorkspaces.supported = true`；扩展不会在未经用户触发覆盖操作时修改任何本地或远端文件。

### 已知限制

- 仅比对普通文件（及解析后的文件符号链接），空目录不会出现在差异树中。
- 不比对文件权限（mode）、属主（uid/gid）；上传/下载同步不会自动删除本地或远端多余文件，仅支持对`仅远端`文件手动确认后逐个执行「删除远端」。
- 目录符号链接默认不跟随（可通过 `visualRemoteDiff.followDirectorySymlinks` 开启）。
- 远端文件内容默认按 `UTF-8` 解码显示，非 UTF-8 编码源码可能在 Diff 编辑器中出现乱码。
- `remotePath` 必须在远端存在且具有读取权限，否则扫描会直接报错。
- 多根工作区每次仅对比 `visualRemoteDiff.workspaceFolder` 选中的单个文件夹；`virtualWorkspaces` 暂不支持。
- 首次扫描完成后会监听工作区内的本地文件变化。远端一侧的变化会在窗口重新获得焦点、以及打开某个文件的 Diff 时，对“已有差异”的文件重新复核；远端新增/删除文件只有在开启 `visualRemoteDiff.watch.remoteSweep.enabled` 时才会被自动发现（否则需手动刷新）。`sftp.json` / `sftp.jsonc` 的改动会被监听；文件名若为 `.sftp.json`，仍需手动刷新。

---

## 开发与构建

### 常用脚本

```bash
npm install          # 安装依赖
npm run compile      # 编译 TypeScript 至 build/<YYYYMMDD>/
npm run watch        # 监听源码变动并增量编译
npm test             # 编译并运行单元测试（glob、jsonc、treeModel、confirm、i18n、scanner、diffIndex、treePatch、remoteSweep、remoteTerminal）
npm run package      # 打包生成 VSIX 至 build/<YYYYMMDD>/
```

### 按日期分目录的构建产物

```text
build/
├─ extension.js            # 稳定引导入口（自动加载最新日期目录）
└─ 20261208/               # 当天编译产物（JS、source map 与 VSIX）
   ├─ extension.js
   ├─ controller.js
   └─ visual-remote-diff-0.2.2.vsix
```

- `package.json` 的 `main` 固定指向 `./build/extension.js`，按 **F5** 启动扩展开发宿主即可直接调试。
- 编译与打包脚本会自动生成 `.vscodeignore.generated`，确保每次打包仅包含当天的构建目录。

### 可选 SFTP 端到端集成测试

`test/integration.test.js` 针对真实 SSH/SFTP 服务器验证目录扫描、换行符忽略、二进制识别与双向传输，默认跳过。开启方式如下：

```bash
# macOS / Linux (Bash / zsh)
VRD_INTEGRATION=1 npm run test:integration
```

```powershell
# Windows PowerShell
$env:VRD_INTEGRATION="1"; npm run test:integration
```

可用环境变量（默认连接 `127.0.0.1:2222`）：

| 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `VRD_SSH_HOST` | `127.0.0.1` | 测试 SSH 服务器地址 |
| `VRD_SSH_PORT` | `2222` | 测试 SSH 端口 |
| `VRD_SSH_USER` | `user` | 测试 SSH 用户名 |
| `VRD_SSH_KEY` | `.test-tmp/client_key` | 测试私钥路径 |
| `VRD_SSH_REMOTE_BASE` | `~/.cache/vrd-it-<runId>` | 远端临时测试目录基准路径 |

---

## 贡献与开源协议

欢迎通过 [GitHub Issues](https://github.com/cat-zzz/visual-remote-diff/issues) 反馈问题或建议，或直接提交 [Pull Request](https://github.com/cat-zzz/visual-remote-diff/pulls) 参与改进。

本项目基于 [MIT License](./LICENSE) 开源。
