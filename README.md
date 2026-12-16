# Provider Usage Hub

本地 provider 余额和用量聚合看板。内置的官方 Provider 包括：

- OpenCode Go: `https://opencode.ai/workspace/wrk_01KW9MTABWQ0DNJ014CV528WC2/go`
- DeepSeek: `https://platform.deepseek.com/usage`
- SiliconFlow: `https://cloud.siliconflow.cn/me/expensebill?tab=coupon`

看板会展示可解析到的余额、用量、订阅和券信息，并保留官方页面按钮用于充值或查看详情。

![Provider Usage Hub dashboard](docs/dashboard.png)

## 运行 Web 看板

首次运行时创建项目虚拟环境并安装 Python 依赖：

```bash
UV_CACHE_DIR=/tmp/uv-cache uv venv .venv
UV_CACHE_DIR=/tmp/uv-cache uv pip install -r requirements.txt
```

启动服务：

```bash
uv run python server.py 19765
```

也可以使用启动脚本。首次运行会自动创建 `.venv` 并安装 Python 依赖：

```bash
./launch.sh
```

传入端口即可覆盖默认的 `19765`：

```bash
./launch.sh 19766
```

如果刷新时提示 Playwright 未安装，先确认 `uv run` 使用的是项目虚拟环境：

```bash
uv run python -c 'import sys, playwright; print(sys.executable); print(playwright.__file__)'
```

输出的解释器路径应位于项目的 `.venv/`。如果依赖已经安装但页面仍显示旧错误，请停止此前由 `python3 server.py 19765` 启动的进程，再使用上面的 `uv run python server.py 19765` 重新启动服务。Provider 的旧错误状态会在下一次刷新成功后被覆盖。

启动脚本通过 `/api/health` 确认端口上的进程确实是当前本地 Web；如果端口被旧版本或其他服务占用，会明确报错，不会误报“已经运行”。

所有需要浏览器的 Provider 都由 Playwright 通过本机 CDP 连接当前 BrowserOS。普通页面 Provider 使用由采集器创建的临时标签页，避免导航或关闭用户已有标签页；Sub2API 可以复用已有的同源标签页，以保持实时登录会话和网络指纹一致。纯 API Provider 不连接浏览器。BrowserOS 必须在刷新前启动，并提供 `.browseros/config.json` 中记录的 CDP 端口。

打开后可使用三个页面：

```text
http://127.0.0.1:19765/          Provider 看板
http://127.0.0.1:19765/channels  渠道列表与倍率筛选
http://127.0.0.1:19765/settings  Provider 与刷新设置
```

Provider 看板包含：

- “同步登录态”：检查 BrowserOS 的实时登录态，必要时创建临时同源页面，不复制 profile 或导出 token。
- “刷新全部”：一次并行刷新（API 并行，其余 Provider 复用同一个实时 BrowserOS 会话）。
- 刷新期间可取消；任务进度会写入本地 `.refresh-job.json`，服务重启后会将未完成任务标记为中断并保留结果。
- 全量刷新出现失败 Provider 时，主页面可使用“重试失败”只重新采集失败项。
- Provider 卡片上的“刷新”：只刷新当前 provider。
- “打开全部”：一次打开所有 provider 主页面。
- 按用户配置的分组和顺序展示余额、额度、订阅指标及错误状态。
- 自动、全部、单 Provider 和渠道刷新共享同一个刷新协调器，不会同时争用浏览器会话或覆盖快照。

渠道页汇总 Sub2API 类渠道监控数据，默认展示全部已采集渠道，并可按模型、状态、可用性、倍率识别情况和 Provider 筛选；已识别倍率的渠道按实际倍率从低到高排序。尚未刷新、需要登录、采集失败或正在使用旧数据的 Provider 也会显示在渠道页状态区和筛选列表中。实际倍率为 `渠道显示倍率 / 充值比例`；例如充值比例为 `1:10`，Provider 的 `recharge_ratio` 配置为 `10`。列表同时显示最近状态时间线、延迟和 7 天可用率。
渠道刷新使用独立后台任务，支持进度、取消、失败项重试，并在服务重启后保留中断状态和已完成结果。

设置页支持：

- 新增、编辑、启用、停用和删除 Provider。
- 设置分组、批量移动 Provider，并用上下按钮调整整体顺序。
- 导入、导出 Provider JSON；可选择“合并”或“替换”，完成后显示新增、更新、未变化和删除数量。密钥不会进入导出文件。
- 配置本地服务的自动刷新间隔，默认关闭。
- 在 DeepSeek Provider 编辑器内保存或清除本地 API Key。也可继续使用 `DEEPSEEK_API_KEY` 环境变量，环境变量优先。
- 添加通用页面 Provider，以插件兼容的 `secondaryUrls` 和 `parserRules` JSON 配置多页面 CSS/正则解析。

扩展设置页的“本地 Web 同步”支持从本地服务预览并拉取配置，或将扩展配置预览并推送到本地服务。推送配置时，扩展会优先读取已打开的同域 Sub2API/EZAIClub 标签页；没有可用标签页时，也可使用扩展短期缓存中的完整登录会话。配对令牌在 Web 设置页生成，可轮换；同步地址仅允许本机回环地址。应用同步时会校验配置 revision，预览后如果另一侧发生变化会拒绝覆盖。本地 Web 的所有写接口都要求当前配对令牌，内置页面会自动附加；自行调用 API 时需发送 `X-Provider-Sync-Token` 请求头。服务端同时拒绝非回环地址的 `Host` 请求。

扩展主动推送到本地 Web 的认证会话只保存在 `.provider-secrets.json`，不会写入 Provider 配置、导出文件或刷新快照；注入和回写也只允许配置中的 Provider 源站。Web 端从 BrowserOS 刷新 Sub2API 时不会导出 token，而是在同源页面上下文中于到期前 2 分钟主动刷新，收到 401 后强制刷新并重试一次；轮换后的 access token、refresh token 和过期时间只写回该站点的 Local Storage。扩展端仍会把轮换结果写回页面并短期缓存到 `chrome.storage.session`。

设置保存后，已经打开的 Provider 和渠道页面会自动重新读取配置；标签页重新获得焦点时也会检查最新分组和顺序。

## BrowserOS 登录态

本地 Web 不再启动独立 Chromium，也不再使用 BrowserOS profile 副本。推荐先在 BrowserOS 登录相关站点；刷新时后端通过 `.browseros/config.json` 中的 CDP 端口连接实时浏览器。普通页面采集始终创建专用临时标签页；刷新成功或发生普通采集错误时自动关闭，检测到登录失效时则保留并置前，供用户重新登录。Sub2API 会优先复用已有的同源标签页，并只在该页面执行 refresh 和数据 API，不导航或关闭用户原本已有的标签页。

Sub2API 的同源页面复用逻辑不绑定具体站点名称或域名，而是由 Provider 的 `type: "sub2api"` 和 `targetUrl` 动态确定 Origin。兼容相同 Sub2API 认证及数据接口的站点可直接复用；站点需要提供 `/api/v1/auth/refresh`、`/api/v1/auth/me` 等对应接口，并使用 `auth_token`、`refresh_token`、`token_expires_at` 这组 Local Storage 字段。

看板的“同步登录态”只使用当前 BrowserOS 实时会话，不复制 profile，也不把 Local Storage token 写入本地 secret。此检查不是刷新前置条件；单 Provider、全量和渠道刷新都会自行连接 BrowserOS。BrowserOS 未运行或 CDP 不可用时，需要浏览器的 Provider 会明确报告浏览器不可用。

## 登录态契约与手工验收

扩展和本地 Web 使用内部的 Provider 认证会话 v1，结构定义见 [`schemas/provider-auth-session-v1.schema.json`](schemas/provider-auth-session-v1.schema.json)。会话按 `providerId` 和 Origin 隔离，并在 `/api/v1/auth/me` 返回稳定用户 ID 或用户名时绑定账号身份。`generation` 与 `updatedAt` 用于拒绝陈旧写入；已绑定账号收到另一账号的会话时会返回 `account_mismatch`，不会用旧账号凭据覆盖当前页面。

快照只公开安全的 `raw.auth` 元数据，包括 `status`、`source`、`identityBound`、`generation`、`expiresAt` 和 `verifiedAt`。`authToken`、`refreshToken` 和用户名不会进入持久化快照、日志或 Provider 配置导出。完整登录会话只允许出现在扩展的 `chrome.storage.session` 或本地 Web 的 `.provider-secrets.json` 中。

建议用同一个 Sub2API Provider 依次完成以下测试。不要在截图、日志或问题反馈中包含 Local Storage Token。

### 1. 准备环境

1. 使用 `uv run python server.py 19765` 重启本地 Web。
2. 打开 `chrome://extensions/` 或 `edge://extensions/`，重新加载扩展。
3. 在安装扩展的浏览器中登录测试 Provider，并保持同源页面打开。
4. Web 实时会话测试还需要在 BrowserOS 中登录同一个账号；普通 Chrome/Edge 和 BrowserOS 的登录态相互独立。

### 2. 扩展刷新和缓存复用

1. 在扩展 Popup 中刷新测试 Provider。预期状态为 `ok`，余额、账号和用量正常更新，Provider 页面不被导航或关闭。
2. 关闭 Provider 页面，不重启浏览器，再次刷新。预期扩展复用 `chrome.storage.session` 中的短期会话并成功刷新。
3. 在 `chrome://extensions/` 的扩展 Service Worker Console 中检查快照：

```js
chrome.storage.local.get("providerSnapshots").then(({ providerSnapshots }) => {
  const snapshot = Object.values(providerSnapshots || {})
    .find((item) => item.type === "sub2api");
  console.log({
    id: snapshot?.id,
    status: snapshot?.status,
    errorCode: snapshot?.errorCode,
    auth: snapshot?.raw?.auth,
    secretLeak: /authToken|refreshToken|Bearer /.test(JSON.stringify(snapshot))
  });
});
```

预期 `auth.status` 为 `authenticated`、`identityBound` 为 `true`、`secretLeak` 为 `false`。如果站点没有提供稳定账号身份，`auth.status` 可能是 `identity_unbound`。

### 3. 到期前主动轮换

在 Provider 页面 DevTools Console 中将过期时间调整到 30 秒后，然后立即从扩展刷新：

```js
localStorage.setItem("token_expires_at", String(Date.now() + 30000));
```

预期 `/api/v1/auth/refresh` 请求一次，随后 `/api/v1/auth/me` 和数据接口成功；页面中的过期时间被更新到更远的未来，`raw.auth.generation` 增加，快照中仍没有 Token。真实站点必须兼容本文前述 Sub2API refresh 接口和响应结构。

### 4. 扩展推送到本地 Web

1. 打开 `http://127.0.0.1:19765/settings#local-sync`，复制配对令牌。
2. 在扩展设置页的“本地 Web 同步”中填写地址 `http://127.0.0.1:19765`、配对令牌，并选择“合并”。
3. 保持测试 Provider 的登录页面打开，点击“推送到 Web”并确认预览。

预期先显示配置 revision 和变更摘要，完成后显示同步的 Provider 登录会话数量。使用错误令牌时应返回 `invalid local sync token`，且配置和登录态均不改变。认证会话只写入 `.provider-secrets.json`，导出的 Provider JSON 不应包含 Token。

### 5. Web 与 BrowserOS 实时会话

1. 在 BrowserOS 中打开并登录测试 Provider。
2. 在 Web 看板点击“同步登录态”，预期显示已连接的 Provider 数量或名称。
3. 刷新对应 Provider，预期状态为“正常”，原有 BrowserOS 标签页不被导航或关闭。
4. 没有同源标签页时，Web 可以创建临时页；成功后自动关闭，检测到登录失效时则保留并置前。

可在 Web 看板的 DevTools Console 检查公开状态：

```js
fetch("/api/providers").then((response) => response.json()).then((data) => {
  const snapshot = data.providers.find((item) => item.type === "sub2api");
  console.log({
    id: snapshot?.id,
    status: snapshot?.status,
    errorCode: snapshot?.errorCode,
    auth: snapshot?.raw?.auth,
    secretLeak: /authToken|refreshToken|Bearer /.test(JSON.stringify(snapshot))
  });
});
```

预期 `secretLeak` 为 `false`。Web 的实时 BrowserOS 刷新只在对应页面的 Local Storage 中轮换凭据，不把 Token 写回本地 secret。

### 6. 账号切换保护

此项会改变测试账号状态，建议最后执行：

1. 使用账号 A 完成一次扩展刷新。
2. 不清除扩展缓存，在同一站点退出账号 A 并登录账号 B。
3. 保持账号 B 页面打开，再次刷新同一个 Provider。

预期刷新显示旧数据或失败，`errorCode` 为 `ACCOUNT_MISMATCH`，`raw.auth.status` 为 `account_mismatch`，错误信息包含 `different account`。账号 B 页面中的 Local Storage 不应被账号 A 的缓存覆盖。

确认没有刷新任务运行后，可在扩展 Service Worker Console 清除临时状态，再次刷新以绑定账号 B：

```js
await chrome.storage.session.clear();
```

该操作会清除扩展的短期登录会话和临时刷新任务，但不会删除 Provider 配置和持久化快照。

## 配置

默认不需要配置即可运行。推荐直接通过设置页管理。也可以从示例文件开始手工配置：

```bash
cp providers.example.json providers.local.json
```

然后编辑 `providers.local.json`。

本地文件不会提交：

- `providers.local.json`
- `.provider-cache.json`
- `.provider-secrets.json`
- `result.json`
- `dumps/`

本地 Web 支持官方 API、浏览器采集、Sub2API 类渠道和通用 `page` Provider。插件导出的通用页面 Provider 可以直接导入；当前网页自动识别、访问页面触发刷新、工具栏角标属于扩展运行时能力，不适用于本地服务。

扩展和本地 Web 共用 [`schemas/provider-config-v5.schema.json`](schemas/provider-config-v5.schema.json) 定义的 portable v5 配置。两端运行时都会检查 v4/v5 的字段形状，业务校验再额外检查 URL、正则和解析规则安全性；高于当前支持范围的 schema 版本会明确拒绝，避免按旧规则误读未来配置。导入接受单个 Provider、Provider 数组或 `{ "providers": [...] }`；导出统一使用 camelCase。`note`、`refreshOnVisit` 等扩展字段会由本地 Web 保留并重新导出，即使本地采集不使用这些字段。合并旧版配置且未提供 `note` 时会保留现有备注，v5 显式提供空备注才会清除。空的可选选择器和暂未配置解析规则的通用页面允许导入，刷新时会在 Provider 状态中提示缺少可采集指标。

Provider 的稳定注册信息与采集实现分开维护。Python 端由 `provider_definitions.py`、扩展端由 `extension/src/shared/provider_definitions.js` 统一声明类型、默认采集模式以及渠道、自动识别、本地认证同步等可选能力；具体 HTTP、页面解析和浏览器操作仍留在各自 Provider/Adapter 实现中。新增 Provider 时应先注册定义和能力，再接入采集实现，注册表一致性测试会拒绝只有定义或只有实现的未完成接入。

“合并”会按 ID 更新已存在的 Provider 并追加新 Provider，其他配置保持不变；“替换”会删除导入文件中不存在的 Provider。扩展执行替换时仍会保留内置 Provider。

## CLI

列出 provider：

```bash
uv run python crawler.py --list-providers
```

刷新单个 provider：

```bash
uv run python crawler.py --provider siliconflow
```

刷新所有 provider：

```bash
uv run python crawler.py --all
```

探索登录后页面文本：

```bash
uv run python crawler.py --provider PROVIDER_ID --explore
```

## 输出

- `result.json`: CLI 最近一次输出。
- `.provider-cache.json`: Web/API 最近一次成功或失败快照。
- `dumps/{provider}.txt`: parser 无法识别字段时的探索文本。

## 浏览器插件版

当前仓库同时包含 Chrome/Edge Manifest V3 插件实现。加载扩展时请选择 `extension/` 目录，不要选择仓库根目录。

```text
/home/cv/crash-crawler/extension
```

加载步骤：

1. 打开 `chrome://extensions/` 或 `edge://extensions/`。
2. 开启“开发者模式”。
3. 点击“加载已解压的扩展程序”，选择上面的 `extension/` 目录。
4. 更新代码后，在扩展管理页点击“重新加载”。

插件版不需要启动 `server.py`，也不需要同步 BrowserOS profile。它会直接使用当前浏览器的登录态访问 provider 页面；DeepSeek API Key 在编辑内置 DeepSeek Provider 时配置，并独立保存到 `chrome.storage.local`。

### 站点导航

点击扩展图标，默认打开「最近访问」。列表按今天、昨天、近七天、更早分段。没有访问记录时会显示所有已启用的站点。切换到「全部站点」可按分组浏览，在两个导航视图中都可以搜索全部站点的名称、域名、备注与分组。

按 `Alt+Shift+U` 可打开插件，快捷键可在 `chrome://extensions/shortcuts` 中更改。弹窗默认聚焦搜索框，用 ↑ 和 ↓ 在可见结果中选择，按 Enter 切换或打开站点，按 Ctrl / ⌘ + Enter 在后台新建标签页。Esc 清除选择和搜索词。

弹窗和设置页的搜索框支持中文、全拼和拼音首字母。例如输入 `zhongzhuanzhan` 或 `zzz` 都能找到「中转站」。拼音匹配在本地完成，多音字按单字常用读音匹配。使用中文输入法时，确认候选词后再筛选。

- **收藏任意网站**。点击「＋ 收藏站点」保存当前页面，也可以手动输入 HTTP 或 HTTPS 地址。默认带入当前页面的路径，省略查询参数与片段。每个源（协议、主机和端口相同）只需收藏一次。收藏无需登录，也不会启用余额采集。
- **常用站点**。点击星标固定或取消固定，拖动顶部常用站点可以排序。点击行尾的「•••」可编辑简称、移出最近记录或删除纯导航收藏。删除收藏需要再次点击确认。
- **打开与切换**。单击站点会优先切换到当前窗口已打开的同源标签页，也会查找其他普通窗口。中键或 Ctrl / ⌘ 加单击会新建后台标签页。扩展通过浏览器本地的 `favicon` 接口显示站点图标。未访问过的站点可能显示默认图标。
- **站点授权**。收藏时可选择申请该站点的访问权限，用于识别已打开的标签页并记录前台访问。未授权时仍可通过插件打开和记录最近访问，浏览器可能无法识别其他标签页。已授权的站点可在浏览器的扩展设置中撤销权限。
- **仅导航**。勾选顶部「仅导航」会暂停整个插件的余额与渠道监控，清除角标并隐藏对应入口。取消勾选后恢复原有刷新设置。也可以通过某个 Provider 行尾的「•••」单独暂停它的监控。现有监控默认保留，暂停时保留配置和最近快照。
- **访问时更新**。在站点行尾点击「•••」，将监控方式改为「访问时更新」。插件会跳过该站的定时刷新，在你访问已授权页面时更新，仍支持手动刷新。已打开的页面可重新加载一次以启用新监听。选择「自动监控」即可恢复原有设置。

进入「余额监控」后可切换「紧凑列表」，插件会记住显示方式。「打开全部」针对所有监控站点，「打开待登录」仅针对需要登录的站点，两者均在后台打开，并跳过已识别的同源标签页及本批次的重复来源。浏览器未提供网址的标签页无法参与去重。

进入「余额监控」可以筛选「需要登录」「待访问」等状态，点「打开站点」可切换到已有的标签页。登录后页面发生变化时，插件会合并短时间内的多次检查，也可以点「重新检查」。检查失败时会保留并标注上次成功的数据。「最近检查」包含失败的尝试，「最近成功」只记录成功读取数据的时间。

### 登录恢复与自动重试

- **需要登录**。插件暂停该站的定时刷新。已启用「访问页面时自动更新」或「访问时更新」的站点，在你登录并保持页面可见后会自动检查。未开启访问更新的站点，登录后请点「重新检查」。检查成功后自动恢复原有监控方式。
- **其他检查失败**。网络异常、超时、访问受限等不会单独触发登录暂停。定时检查连续失败时，重试间隔按设置的 2 倍、4 倍、8 倍依次延长，最长 24 小时。插件在到期后的首个定时任务中重试，余额卡片显示最早重试时间。
- **随时重试**。手动刷新和已启用的访问更新无需等待，也不会因失败继续延长重试间隔。重启浏览器后仍会保留暂停和降频状态。「仅导航」始终优先。

收藏、固定顺序、导航简称、单站监控方式、仅导航设置和访问记录只存储在本机扩展中，不包含在 Provider JSON 导出或本地 Web 同步中。重新加载扩展会保留这些数据，卸载扩展会清除本地数据。

### Provider 管理

用户可以自行新增 provider，不需要改插件源代码：

- 点击“新增来源”，填写名称、页面 URL，并按需添加余额、额度或文本指标。
- NewAPI 和 Sub2API 可使用设置页中的专用模板创建，不需要手写解析规则。
- 每个指标使用 CSS 选择器取值，可以选择元素属性和匹配序号；额度支持从同一元素读取 `$50.15 / $50.00`，也支持分别选择已用值和总额。
- 点击“测试”直接预览余额、额度、文本和逐规则诊断，测试不会写入正式快照。
- 保存或测试新域名时，浏览器会申请对应站点的访问权限。
- 已授予的可选站点权限会保留，避免多个设置页同时保存时出现权限申请与回收竞态；如需撤销，请在浏览器的扩展站点权限设置中操作。
- 内置 provider 可改名称、主页 URL 和附加页面（例如 OpenCode workspace），解析类型不可改；也可复制成自定义来源。“导入 Provider 配置”和“导出”用于分享 JSON 配置。批量导入会整体校验，不会只导入其中一部分。
- 编辑 Provider 时可以填写分组。设置页支持多选 Provider 后批量移动或新建分组，也可重命名、删除分组；拖拽和上下箭头可调整 Provider 及整个分组的顺序。分组操作会立即保存，Popup 的「全部站点」按保存顺序分组展示并支持折叠。默认只展开第一组，其他组折叠；可在全局设置中关闭“默认折叠 Provider 分组”。
- 刷新后工具栏角标会提示异常/建议充值数量；popup 打开时会跟随 storage 中的最新快照更新。
- Popup 执行“刷新全部”时可以取消；已完成的 Provider 会保留快照，排队中的 Provider 标记为已取消，保留原有快照。后台恢复中断的重试任务时，只处理原任务范围内尚未完成的站点。
- 修改站点地址、类型、解析规则等采集配置时，插件会清理该站旧快照并忽略旧配置的迟到结果。仅修改名称、备注或分组会保留快照。
- Popup 检测到失败或过期快照时可“重试失败”，只重新采集异常 Provider。
- 设置页可配置后台自动刷新（默认每 30 分钟，可关）。默认只使用 API/HTTP 或复用已打开页面，不会静默创建后台标签页；也可显式选择“仅 API / HTTP”或允许后台标签页。
- 内置来源默认在用户访问对应站点时主动更新；自定义来源需在编辑器中显式启用“访问页面时自动更新”。监听页面的 content script 只发送访问通知，指标仍由后台按已验证的 CSS/正则规则解析。
- 部分内置 Provider 会优先使用站点内部 API，失败时再回退到页面 DOM 解析。
- SiliconFlow 优先走内部 API（页面 `SF_SUBJECT_ID` + `x-subject-id` 请求 `/walletd-server/.../wallets`），失败时再回退到页面 DOM 解析。
- 站点内部 API 所需的临时登录字段只短期缓存到 `chrome.storage.session`，按 provider 和 origin 隔离；不会写入持久化快照或日志，鉴权失败后会立即清除。
- 页面解析不会枚举站点的 `localStorage` 或 `sessionStorage`；内置 API 只读取明确需要的登录字段。
- 导入来源会限制页面数、规则数、正则复杂度和最长等待时间，异常配置会在保存前被拒绝。
- DeepSeek API Key 不属于 Provider JSON，不会随 Provider 配置导入或导出；编辑内置 DeepSeek Provider 时可更新或显式清除已保存的密钥。

### 从当前网页添加 Provider

在已登录的中转站页面打开插件，进入「余额监控」，点击「添加到 Provider」即可检测当前站点。自动识别成功后，同源导航收藏会升级为 Provider，并保留简称、固定顺序和最近访问记录。

- 当前支持自动识别 NewAPI 和 Sub2API。
- 插件只在用户点击后检测当前页面，不会在后台扫描所有标签页。
- 已存在的同域 Provider 不会重复添加；同域的通用页面 Provider 会原地升级，并保留 ID、名称、分组、充值比例、启用状态和访问时刷新设置。
- 识别为 Sub2API 时会同时读取初始余额快照和渠道数据。渠道接口暂时失败不会阻止添加，可在渠道页重新刷新。
- 未登录或无法识别的站点不会写入配置。

### 渠道倍率排行

在关闭「仅导航」的情况下，点击「渠道」会打开独立的渠道页。该页面提供以下功能。

- 汇总所有支持渠道数据的已配置 Provider。
- 在状态区显示尚未刷新、需要登录、采集失败和使用旧数据的 Provider，即使它还没有任何渠道行。
- 默认展示所有已采集渠道，并按已识别实际倍率从低到高排序；未识别倍率的渠道排在末尾。
- 可按模型、监控状态、当前可用性、倍率是否已识别和 Provider 过滤；选择“当前可用”即可得到原来的最低倍率可用渠道视图。
- 展示当前状态、最近状态时间线、倍率来源和最近检查时间。
- 可只刷新支持渠道数据的 Provider。
- 渠道刷新期间显示逐 Provider 进度，可取消当前任务；失败后可只重试异常渠道 Provider，关闭再打开页面也会继续显示仍在运行的任务。
- 实际倍率按 `渠道显示倍率 / Provider 充值比例` 计算。例如充值比例为 `1:10` 时，配置 `rechargeRatio: 10`，显示倍率会再除以 10。

### Provider 配置格式

设置页不要求用户直接编辑 JSON。导出的 v5 Provider 格式示例：

```json
{
  "schemaVersion": 5,
  "id": "example-page",
  "name": "Example",
  "note": "团队公用账号，月底前续费",
  "group": "常用",
  "type": "page",
  "targetUrl": "https://example.com/dashboard",
  "rechargeRatio": 1,
  "enabled": true,
  "refreshOnVisit": false,
  "secondaryUrls": [
    { "id": "subscriptions", "label": "订阅页", "url": "https://example.com/subscriptions" }
  ],
  "parserRules": {
    "loginHints": ["Login", "Sign in", "登录"],
    "readySelector": ".account-balance",
    "balances": [
      {
        "id": "balance-1",
        "pageId": "main",
        "label": "余额",
        "selector": ".account-balance",
        "attribute": "textContent",
        "index": 0,
        "currency": "USD"
      }
    ],
    "quotas": [
      {
        "id": "quota-1",
        "pageId": "subscriptions",
        "label": "每周用量",
        "mode": "combined",
        "selector": ".weekly-usage",
        "currency": "USD",
        "resetSelector": ".weekly-reset"
      }
    ],
    "textMetrics": [
      {
        "id": "text-1",
        "pageId": "subscriptions",
        "label": "到期时间",
        "selector": ".expires-at",
        "attribute": "textContent",
        "index": 0
      }
    ]
  }
}
```

旧版 v1-v3 配置仍可导入和运行；缺少 `group` 的 Provider 会进入“未分组”，缺少 `rechargeRatio` 时按 `1` 处理。CSS 选择器取得的文本需要进一步裁剪时，可以在指标的“正则提取”中填写正则和捕获组。

插件刷新策略：

- “刷新全部”按实际采集步骤调度：网络步骤和页面步骤使用独立并发池，不再静态地把 provider 分成 API/Page 两批。
- 每个 provider 完成后立即写入快照；刷新运行状态保存在 `chrome.storage.session`，Service Worker 重启后会跳过已完成来源、继续未完成来源并清理遗留标签页。
- 自动刷新默认禁止新建后台标签页；手动刷新仍允许完整的页面降级路径。
- 多页 Provider 会复用同一个后台标签页导航，避免每个 URL 都新建标签。
- 渲染等待依赖 ready 文本/选择器与稳定采样，不再叠加大段固定 sleep。
- 快照的 `raw.collection` 会记录各采集策略的成功/失败、耗时和 fallback 原因，并对 Token、Cookie、API Key 做脱敏。

回归测试：

```bash
npm run test:all
```

也可以分别运行 `npm test` 或 `npm run test:python`。Node 测试按文件串行执行，避免共享浏览器 mock 相互污染。
