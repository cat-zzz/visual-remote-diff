# Visual Remote Diff

在 VS Code 侧边栏中对比**本地工作区**与**远端 SSH/SFTP 目录**的源码差异：只显示有差异的文件，保留文件夹层级，点击文件即可在原生 Diff 编辑器中查看「左侧远端 / 右侧本地」。


## 功能

- **专属侧边栏面板**：以项目根目录为顶层节点，只展示存在差异的文件，保留文件夹层级；子文件夹首次加载时默认折叠，统计信息显示在悬停提示中。
- **与资源管理器一致的图标**：文件和文件夹使用当前文件图标主题（与资源管理器相同）；差异状态通过文件名颜色（Git 装饰色）和悬停提示表达。
- **原生 Diff**：点击文件节点，左侧为远端文件（虚拟文档）、右侧为本地文件；单侧存在的文件用空白侧对比，布局与 Git 面板一致（跟随 VS Code 原生 Diff 编辑器）。
- **兼容 `sftp.json`**：读取 `host`、`port`、`username`、`password`、`privateKeyPath`、`passphrase`、`remotePath`、`ignore`，并支持 `profiles` 多配置与 JSONC 注释。
- **智能忽略**：内置 `.git`、`build`、`debug`、`install`、`third_party`、`.idea`、`.vscode`、`.claude`、`.codex`、`node_modules` 等目录，支持 glob、目录前缀与 `!` 反忽略。
- **快速比对**：先用文件大小 / mtime 过滤，再对候选文件计算 SHA-256；可忽略 CRLF / LF 差异，二进制文件不会被误判。
- **并发与取消**：远端目录扫描、内容比对均可配置并发数，带进度通知与取消按钮。
- **远端视角**：Diff 编辑器固定为左侧远端、右侧本地；文件名颜色与 Diff 编辑器一致（仅本地存在为新增色，仅远端存在为删除色）。
- **快捷操作**：刷新、上传本地覆盖远端、下载远端覆盖本地（文件和文件夹均可，文件夹会递归处理整个子目录）、复制远端路径、打开本地文件。
- **配置感知**：修改 `visualRemoteDiff.*` 或 `sftp.json` 后会提示刷新；激活后可自动扫描。

## 快速开始

1. 用 VS Code 打开本地项目文件夹。
2. 在项目里创建 `.vscode/sftp.json`（也可以使用现有的 SFTP 扩展配置）：

   ```json
   {
     "host": "192.168.1.10",
     "port": 22,
     "username": "dev",
     "privateKeyPath": "~/.ssh/id_ed25519",
     "remotePath": "/home/dev/my-project",
     "ignore": ["**/*.log"]
   }
   ```

   使用密码时把 `privateKeyPath` 换成 `"password": "..."`。

3. 点击活动栏中的 **Remote Diff** 图标，再点击标题栏的刷新按钮（或执行命令 `Remote Diff: 刷新差异`）。
4. 展开目录树，点击有差异的文件即可打开 Diff。

如果没有任何 `sftp.json`，也可以在设置中配置 `visualRemoteDiff.connection.host`、`username`、`privateKeyPath`、`remotePath` 等字段。

## 配置

### sftp.json

默认依次查找（相对工作区根目录）：

1. `.vscode/sftp.json`
2. `sftp.json`
3. `.sftp.json`
4. `.vscode/sftp.jsonc`
5. `sftp.jsonc`

可通过 `visualRemoteDiff.sftpJsonPath` 指定其他路径。文件支持 `//`、`/* */` 注释和尾随逗号。

| 字段 | 说明 |
| --- | --- |
| `host` | 必填，SSH 主机名或 IP |
| `port` | 默认 `22` |
| `username` | 必填，SSH 用户名 |
| `password` | 密码（与私钥二选一或同时提供） |
| `privateKeyPath` | 私钥路径，支持 `~`；相对路径优先相对工作区根目录解析 |
| `passphrase` | 加密私钥的口令 |
| `remotePath` | 远端根目录；留空表示登录用户主目录，支持 `~/xxx` |
| `ignore` | 额外忽略规则数组（glob），见下文 |
| `profiles` / `defaultProfile` | 多配置；使用 `visualRemoteDiff.profile` 选择，留空用 `defaultProfile` 或第一个 profile |
| `hostFingerprint` | 可选，期望的主机密钥指纹（`SHA256:...` 或 `MD5:...`） |
| `agent` | 可选，SSH Agent socket 路径 |

其余字段（如 `watcher`、`uploadOnSave`、`syncOption`）会被忽略。

**优先级**：`sftp.json` 中的字段优先；缺失字段回退到 `visualRemoteDiff.connection.*` 设置；两者都没有时使用默认值。有效忽略规则 = 内置默认规则（可关闭）+ `sftp.json` 的 `ignore` + 设置 `visualRemoteDiff.ignore`。

### 扩展设置

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `visualRemoteDiff.sftpJsonPath` | `""` | 自定义配置文件路径；留空自动查找 |
| `visualRemoteDiff.profile` | `""` | `profiles` 中选择的 profile 名称 |
| `visualRemoteDiff.workspaceFolder` | `""` | 多根工作区中选择用于比对的文件夹 |
| `visualRemoteDiff.connection.host` / `port` / `username` / `password` | — | 无 `sftp.json` 或字段缺失时的回退连接信息 |
| `visualRemoteDiff.connection.privateKeyPath` / `passphrase` / `agent` | — | 同上 |
| `visualRemoteDiff.connection.remotePath` | `""` | 同上 |
| `visualRemoteDiff.hostFingerprint` | `""` | 固定主机密钥指纹，防止中间人替换主机 |
| `visualRemoteDiff.ignore` | `[]` | 额外忽略规则，`!` 可取消内置规则 |
| `visualRemoteDiff.useDefaultIgnores` | `true` | 是否使用内置忽略目录 |
| `visualRemoteDiff.concurrency` | `6` | 远端目录扫描并发数（1–32） |
| `visualRemoteDiff.compareConcurrency` | `4` | 内容比对并发数（1–32） |
| `visualRemoteDiff.ignoreLineEndings` | `true` | 比对时忽略 CRLF / LF 差异 |
| `visualRemoteDiff.fastFilter` | `true` | 大小相同且 mtime 相差 ≤ 2 秒时跳过哈希（速度优先；如需每次都校验内容请关闭） |
| `visualRemoteDiff.maxCompareFileSizeMB` | `16` | 超过该大小的文件只比较大小 / mtime；`0` 表示不限制 |
| `visualRemoteDiff.connectTimeoutMs` | `15000` | SSH 连接超时 |
| `visualRemoteDiff.followDirectorySymlinks` | `false` | 是否跟随指向目录的符号链接 |
| `visualRemoteDiff.autoRefresh` | `true` | 扩展激活后自动扫描一次 |

## 忽略规则

规则同时应用于本地与远端，匹配的是相对路径（统一用 `/`）：

- 不含 `/` 的模式匹配任意层级的同名文件或目录，例如 `node_modules`、`*.log`、`.git`。
- 支持 `*`、`?`、`**`、`{ts,js}`、`[0-9]`。
- 以 `/` 结尾表示只匹配目录：`build/` 不会忽略名为 `build` 的普通文件。
- `!` 表示取消忽略，按顺序后者覆盖前者：`["*.log", "!keep.log"]`。

内置默认规则：

```text
.git .svn .hg .vs .idea .vscode .claude .codex .cursor
node_modules bower_components __pycache__ .pytest_cache
.mypy_cache .ruff_cache .cache
build dist out debug release install
third_party third-party 3rdparty 3rd_party vendor target
.DS_Store
```

如果希望比对 `install/` 等内容，可在设置中写 `"visualRemoteDiff.ignore": ["!install"]`，或关闭 `useDefaultIgnores`。

## 差异判定

1. 递归扫描本地与远端（忽略规则对两侧同时生效），得到相对路径集合。
2. 仅本地存在 → `A`（仅本地）；仅远端存在 → `D`（仅远端）。
3. 两侧都存在：
   - 大小不同 → 默认直接判定为 `M`；若开启 `ignoreLineEndings`，会再比较去除 CR 后的 SHA-256，只有换行符不同则视为一致。
   - 大小相同 → `fastFilter` 开启且 mtime 相差 ≤ 2 秒时视为一致；否则计算两侧 SHA-256。
   - 超过 `maxCompareFileSizeMB` 的文件不读取内容，使用大小 / mtime 判断。
4. 二进制文件（前 8 KB 含 NUL）在哈希时不会去除 CR，避免把不同二进制误判为相同。
5. 上传 / 下载使用逐字节复制，完成后本地与远端内容必然一致，因此直接在内存中移除对应节点，无需再次扫描；只有点击刷新或配置变更时才会执行全量比较。

## 界面与操作

- 顶层显示项目根目录（工作区文件夹名），默认展开；其下的子文件夹首次加载时默认折叠，之后刷新会保留你的展开状态；差异统计显示在悬停提示中。
- 文件节点只显示文件名，并使用资源管理器同款文件图标；颜色与 Diff 编辑器保持一致：文件只存在于 Diff 右侧时显示新增色，只存在于左侧时显示删除色，两侧都存在时显示修改色。悬停可查看相对路径、状态、本地 / 远端的大小与修改时间。
- 单击文件即可打开差异，编辑器中左侧为远端、右侧为本地；仅一侧存在时，缺失的一侧显示为空文件，文件路径与语言保持一致。
- Diff 编辑器沿用 VS Code 原生行为（与 Git 面板的差异视图一致），不会强制并排或内联布局。
- 文件右键菜单 / 行内按钮：
  - **上传本地覆盖远端**（会弹出模态确认）
  - **下载远端覆盖本地**（会弹出模态确认，可取消）
  - **复制远端路径**（仅远端存在的文件没有可复制路径）
  - **打开本地文件**
- 文件夹（含项目根目录）行内按钮：**上传本地文件覆盖远端** / **下载远端文件覆盖本地**，会递归处理该文件夹及其所有子目录中的差异文件，并显示进度、支持取消。同步完成后直接在树中移除已一致的文件，**不会重新扫描整个目录**。
- 覆盖确认弹窗提供 **覆盖并本窗口内不再提示** 按钮：点击后会执行本次覆盖，并在当前 VS Code 窗口内跳过同方向（上传或下载）的后续确认。该选择只保存在内存中，重新加载窗口或新开窗口后会恢复提示。
- 二进制文件不会显示乱码文本 Diff，而是给出上传 / 下载选项。
- 远端文件超过 50 MB 时不会载入编辑器，可选择下载到本地。
- 状态栏显示当前差异数量，点击可刷新。
- 若尚未创建 `.vscode/sftp.json`，欢迎页的“打开 / 创建配置”会生成模板并打开；没有打开项目文件夹时会提示先打开文件夹或改用扩展设置。
- 扫描过程中可在进度通知中点击取消，或执行 `Remote Diff: 取消扫描`。

## 安全说明

- 每次连接都会把远端主机密钥指纹写入 **输出 → Remote Diff** 日志。设置 `hostFingerprint` 后会严格校验，不匹配则拒绝连接。
- `password` / `passphrase` 保存在 `sftp.json` 或 VS Code 设置中，均为明文；优先推荐私钥或 SSH Agent。
- 上传 / 下载都会修改文件，默认均需在模态对话框中确认；选择“覆盖并本窗口内不再提示”后，当前窗口内同方向的操作将直接执行（新窗口仍会确认）。扩展不会在没有用户操作的情况下修改任何文件。

## 已知限制

- 只比较文件；空目录不会出现在树中。
- 不比较权限、属主等文件属性，也不会删除远端或本地的多余文件。
- 目录符号链接默认不跟随（防止循环）；文件符号链接会被解析为文件。
- 文本按 UTF-8 读取；远端非 UTF-8 源码可能显示乱码。
- 远端 `remotePath` 必须存在且可读，否则会直接报错。
- 多根工作区一次只比对 `visualRemoteDiff.workspaceFolder` 选择的一个文件夹。

## 开发

```bash
npm install
npm run compile   # 编译到 build/<编译日期>/
npm run watch     # 监听并编译到 build/<编译日期>/
npm test          # 单元测试：glob、JSONC、目录树模型
```

编译产物按本地日期存放：

```text
build/
├─ extension.js          # 固定入口，自动加载最新的日期目录
├─ 2026-12-08/           # 当天编译产物（JS + source map）
│  ├─ extension.js
│  ├─ controller.js
│  └─ ...
└─ 2026-12-09/
   └─ ...
```

`package.json` 的 `main` 始终指向 `build/extension.js`，因此切换日期不会影响 VS Code 加载扩展。打包时只包含**当天**的目录，历史日期目录保留在本地但不会进入 VSIX。

按 `F5` 启动扩展开发宿主。打包 VSIX 时使用专用脚本（会自动编译、生成仅包含当天构建的 ignore 文件，并输出到当日目录）：

```bash
npm run package
# 产物：build/<编译日期>/visual-remote-diff-0.1.0.vsix
```

可选的端到端测试（需要一台可登录的 SSH/SFTP 服务器及私钥）：

```bash
VRD_INTEGRATION=1 node --test test/integration.test.js
```

可用环境变量：`VRD_SSH_HOST`、`VRD_SSH_PORT`、`VRD_SSH_USER`、`VRD_SSH_KEY`、`VRD_SSH_REMOTE_BASE`。

## License

MIT
