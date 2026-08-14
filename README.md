# DeepSeek Harness 飞牛 fnOS 应用（FPK 源）

> 目标：把 [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）打包成 fnOS 应用（`.fpk`），
> 接入飞牛**统一网关**（桌面图标 + 反向代理 + 登录态），并遵循 fnOS 应用规范（非 root 运行、数据持久化、生命周期管理）。
>
> 方案类型：**原生（Native）FPK**，依赖 fnOS 系统级 Node.js 24 运行时。
> 本目录即 FPK 源文件（manifest / cmd / config / ui / app），`app.tgz` 由打包脚本生成后合并出包。
> 当前状态：可构建、可安装。dsh 为开发者预览版，升级需关注破坏性变更。

---

## 1. 结论速览

| 项 | 取值 |
|---|---|
| 应用标识（appname） | `deepseekharness` |
| 显示名 | DeepSeek Harness |
| 监听端口 | `3080`（`dsh web` 默认端口，manifest `service_port` 同步） |
| 运行时依赖 | Node.js 24（fnOS 系统运行时，路径 `/var/apps/nodejs_v24/target/bin`） |
| dsh 版本基线 | `0.1.0-rc.6`（npm `@deepseek-ai/dsh`，纯 JS 无原生依赖，x86/arm 通用） |
| 运行身份 | 非 root 专用用户 `deepseekharness`（`run-as: package`） |
| 网关接入 | `ui/config` 注册 `.url` 入口，`type: iframe` + **unix socket 代理**（`app/proxy.js`） |
| 数据持久化 | `DSH_HOME` → `var/dsh-home`（profiles/配置/会话）；工作区 → 共享目录 `shares/workspace` |
| 可见范围 | `allUsers: false` → **仅管理员可见**（agent 可执行命令，默认不开放给普通用户） |
| 构建产物 | 本目录 + `app.tgz` 合并 → `.fpk` |
| 安装方式 | 应用中心「手动安装」或 `trim-cli app install-fpk` |

---

## 2. 总体架构

```
┌────────────────────────── 飞牛 fnOS ──────────────────────────┐
│                                                               │
│  浏览器 ──► 飞牛统一网关（nginx 反代 + SSO 登录态）             │
│              │  /app/deepseekharness/                         │
│              ▼  unix socket: deepseekharness.sock             │
│  网关代理（app/proxy.js，用户 deepseekharness）                │
│    剥掉 /app/deepseekharness 前缀 → 以 loopback 身份转发        │
│    重写响应体绝对路径（/assets、/api 等）+ WS 透传             │
│              │  127.0.0.1:3080                                │
│              ▼                                                │
│  dsh 进程（用户 deepseekharness，非 root）                     │
│  node …/dsh/node_modules/@deepseek-ai/dsh/lib/bin.js web       │
│  ├─ DSH_HOME  = /vol{x}/@appdata/deepseekharness/dsh-home     │
│  ├─ workspace = /vol{x}/@appshare/workspace（文件管理器可见）  │
│  └─ 监听 127.0.0.1:3080（仅回环，不经网关不可达）              │
│                                                               │
│   依赖：/var/apps/nodejs_v24/target/bin（fnOS 系统运行时）     │
└───────────────────────────────────────────────────────────────┘
```

要点：

- 两个进程：`dsh` 主程序（TCP 127.0.0.1:3080）+ 网关代理（unix socket → TCP）。
- fnOS 统一网关要求应用经 **unix socket** 暴露（`ui/config` 的 `gatewaySocket`），
  而 dsh 只支持 TCP 监听，故用 `app/proxy.js` 桥接。
- 代理以 **loopback 身份**转发（Host=`127.0.0.1:3080` + 剥离浏览器 `Origin`/`Sec-Fetch-*` 头）：
  dsh 的配置域 API（`settings.*` / `credentials.*`）是 loopback-same-origin 特权方法，
  即使配置 `--trusted-host` 也只接受 loopback 请求；本机代理等价于本机 curl，属于 loopback 信任域。
  认证由 fnOS 统一网关负责（iframe 需登录态）。

---

## 3. 目录结构

```
deepseekharness-fnos/
├── manifest              # 应用身份证（appname/version/service_port…）
├── health.json           # 健康检查（HTTP GET /，200/302，启动超时 180s）
├── ICON.PNG / ICON_256.PNG  # 应用图标（64/256）
├── cmd/                  # 生命周期脚本（fnOS 调用）
│   ├── main              # start / stop / status（核心）
│   ├── install_callback  # 安装后：建 dsh-home + 工作区 + 工作区说明
│   ├── install_init / upgrade_init / uninstall_init / config_init / config_callback  # 占位空实现
│   ├── upgrade_callback  # 升级后：复用 install_callback 准备目录
│   └── uninstall_callback # 卸载前：确保 dsh 进程退出
├── config/
│   ├── privilege         # run-as: package，用户 deepseekharness
│   └── resource          # data-share: workspace（rw）
├── ui/
│   ├── config            # ★ 统一网关入口注册（iframe + gatewaySocket）
│   └── images/icon_{64,256}.png
└── app/
    └── proxy.js          # ★ 网关 unix socket 代理（构建时打入 app.tgz）
```

> 构建时 `app.tgz`（解压到 `target/`）包含：`dsh/`（npm 安装的 `@deepseek-ai/dsh` 及依赖）、
> `.local/bin`（捆绑 pnpm，供 `dsh plugin` 使用）、`proxy.js`。

---

## 4. 关键文件

### 4.1 manifest（关键字段）

```ini
appname          = deepseekharness
version          = 0.1.0-rc6
display_name     = DeepSeek Harness
source           = thirdparty
os_min_version   = 1.0.0
platform         = x86                # arm 构建时改此行
service_port     = 3080
checkport        = true               # 安装时校验端口占用
ctl_stop         = true               # 应用中心可停止
desktop_uidir    = ui
desktop_applaunchname = deepseekharness.Application
```

### 4.2 ★ 统一网关接入（ui/config）

```json
{
    ".url": {
        "deepseekharness.Application": {
            "title": "DeepSeek Harness",
            "icon": "images/icon_{0}.png",
            "type": "iframe",
            "protocol": "http",
            "port": "",
            "url": "/app/deepseekharness",
            "allUsers": false,
            "gatewaySocket": "deepseekharness.sock",
            "gatewayPrefix": "/app/deepseekharness",
            "control": { "accessPerm": "readonly" }
        }
    }
}
```

机制说明：

- `type: "iframe"`：在网关页面内嵌打开；网关把请求经 `gatewaySocket`（unix socket）转发给应用。
- `gatewayPrefix: /app/deepseekharness`：网关请求路径带此前缀，由 `app/proxy.js` 剥掉后转发给 dsh，
  并重写响应中的绝对路径（`/assets/`、`/api/`、`/plugins/`、`/favicon` 等）补回前缀，保证浏览器从网关前缀加载资源。
- `allUsers: false`：dsh 是**可执行 shell 命令、可读写文件的 agent**，默认只对管理员可见；
  如需开放给普通用户，改为 `true`（并自行评估风险）。
- `port: ""`：不走 TCP 端口映射，一切经 unix socket 代理。

### 4.3 ★ 网关代理（app/proxy.js）

- 监听 unix socket（`target/deepseekharness.sock`，权限 777），网关前置代理指向该 socket。
- 转发前：剥掉 `gatewayPrefix`；替换 Host 为 `127.0.0.1:3080`；删除浏览器标记头
  （`origin`、`sec-fetch-*`、`sec-ch-*`、`referer` 等），使 dsh 视其为 loopback 非浏览器客户端。
- 响应：对文本类（text/javascript/json/xml）重写绝对路径前缀；清 `content-length` 由分块回传。
- 支持 **WebSocket upgrade 透传**（dsh 会话流式输出依赖）。
- 已知修正：把 dsh 前端 CHANNEL_PATTERN 正则改为允许多段路径（`/^\/[\w./-]+$/`），避免 WS 鉴权在子路径下失效。

### 4.4 生命周期（cmd/main）

```bash
export PATH="/var/apps/nodejs_v24/target/bin:$PATH"        # 系统 Node 24
export DSH_HOME="${DSH_HOME:-${TRIM_PKGVAR}/dsh-home}"    # 数据持久化
WORKSPACE="${TRIM_DATA_SHARE_PATHS%%:*}"                   # 共享工作区（回退 var/workspace）
export PATH="${TRIM_APPDEST}/.local/bin:$PATH"             # 捆绑的 pnpm

nohup node "${DSH_ENTRY}" web --port "${TRIM_SERVICE_PORT:-3080}" \
    $(build_trusted_args) >> "${TRIM_PKGVAR}/dsh.log" 2>&1 &
```

- `start`：建目录 → 校验 node / dsh 入口存在 → 后台拉起 → 启动网关代理 → 轮询 `/` 就绪（≤120s）。
- `stop`：TERM → 10s 宽限 → KILL，pid 文件管理 + `pkill` 兜底；代理同步停止并清理 socket。
- `status`：dsh 与代理都存活才 `exit 0`，否则 `exit 3`（fnOS 规范）。
- 失败时错误写入 `$TRIM_TEMP_LOGFILE`（fnOS 会在前端弹窗展示）。
- 依赖 Node 运行时缺失或 dsh 入口文件缺失时明确报错。

### 4.5 数据持久化

| 数据 | 位置 | 说明 |
|---|---|---|
| profiles / 配置 / 会话 / API Key | `var/dsh-home`（DSH_HOME） | 卸载时 **var 保留**，重装可恢复 |
| 默认工作区 | `shares/workspace`（data-share） | 用户在「文件管理 → 应用文件」直接可见可操作；安装时自动写入说明 README |
| 授权目录 | 应用设置 → 授权目录 | 通过 `TRIM_DATA_ACCESSIBLE_PATHS` 注入，dsh 可访问 NAS 其他目录（用户自选） |
| 日志 | `var/dsh.log` | 排障用 |

> `install_type` 默认装到存储卷（`/vol{x}/@appdata/...`），不占系统盘。

### 4.6 健康检查（health.json）

- `type: http`，请求 `/`，接受 200/302；`startup_timeout_seconds: 180`（覆盖 dsh 首次 profile 初始化耗时）。

---

## 5. 核心机制

### 5.1 `--trusted-host` 围栏（防 DNS rebinding）

dsh 绑 127.0.0.1 时**不会自动派生 LAN 地址**；经飞牛网关访问时 Host 头是 NAS 的 IP/域名，
必须显式 `--trusted-host` 否则 `/api` 返回 403。`cmd/main` 的 `build_trusted_args()`：

1. 自动收集本机所有局域网 IPv4（`hostname -I` 回退 `ip`，只保留 IPv4，IPv6 会被 fence 拒绝）；
2. 追加安装向导填写到环境变量 `wizard_trusted_hosts` 的额外域名（逗号分隔）；
3. 全部作为 `--trusted-host` 传入启动命令。

### 5.2 loopback 代理（配置域特权 API）

dsh 的 `settings.*` / `credentials.*` 等 API 是 **loopback-same-origin 特权方法**，
浏览器经网关访问永远带着真实 Host/Origin，会被拒绝。代理以本机进程身份转发
（`Host=127.0.0.1:3080` + 剥离浏览器标记头），等价于本机 curl，天然属于 loopback 信任域，
从而在保证「仅回环可达」的前提下让配置/凭据 API 正常工作。

---

## 6. 安全设计

1. **非 root**：`config/privilege` 声明 `run-as: package`，专用用户 `deepseekharness`，最小权限。
2. **仅回环监听**：dsh 绑 127.0.0.1 + unix socket 代理，只经统一网关可达（网关负责认证），不直接暴露端口到局域网。
3. **默认仅管理员可见**（`allUsers: false`）。
4. **工作区隔离**：默认工作区在应用共享目录；访问 NAS 个人目录必须用户显式授权（fnOS 授权目录机制）。
5. **API Key 归属**：模型 API Key 存于 `var/dsh-home`（仅 root/app 用户可读，普通用户无权限）。
6. **防 DNS rebinding**：`--trusted-host` 白名单（自动 LAN + 用户显式填写），非白名单 Host 的 `/api` 一律 403。
7. **依赖固定**：npm 版本锁定 + `--omit=dev`。

---

## 7. 构建、安装、升级

### 7.1 构建

本目录为 FPK 源。打包时需先构建 `app.tgz`（含 `dsh/` 依赖、`.local/bin` 的 pnpm、`app/proxy.js`），
再与 `manifest`、`cmd/`、`config/`、`ui/`、`health.json`、图标合并为 `.fpk`
（本仓库不含打包脚本，按需补充）。

### 7.2 安装（两种方式）

- **App Center**：应用中心 → 手动安装 → 选择 `.fpk`。
- **trim-cli**：
  ```bash
  trim-cli app install-fpk <pkg>.fpk --volume-id 2 --dry-run --yes   # 先干跑
  trim-cli app install-fpk <pkg>.fpk --volume-id 2 --yes
  ```

### 7.3 升级

1. 等 dsh 发新版 → 重新构建对应版本；
2. 应用中心更新或 `trim-cli app update`；
3. `var/dsh-home` 保留 → 配置/会话/Key 不丢；若新版破坏兼容，回退旧 fpk 即可（`var` 仍在）。

---

## 8. 风险与待验证项

| # | 风险/待验证 | 说明 | 缓解 |
|---|---|---|---|
| 1 | **dsh 是 dev preview** | 破坏性变更频繁 | 固定版本、保留 var 便于回滚 |
| 2 | `--trusted-host` 覆盖不全 | 额外域名需用户手动填 `wizard_trusted_hosts` | cmd/main 已自动收集全部 LAN IPv4 |
| 3 | 响应体路径重写是启发式 | 依赖固定前缀（/assets、/api 等） | 升级 dsh 后冒烟验证 UI 资源与 WS 流式 |
| 4 | Node 24 兼容性 | dsh 未声明 engines | 实机用 fnOS node 跑 `dsh web` 冒烟 |
| 5 | 首次启动耗时 | web profile 自动初始化 | health.json 超时 180s，cmd/main 轮询 120s |
| 6 | 网关 WS 支持 | dsh 会话流式输出走 WebSocket | proxy.js 已实现 upgrade 透传，实机验证 |
| 7 | 授权目录生效 | `TRIM_DATA_ACCESSIBLE_PATHS` 需 fnOS ≥ 1.1.8 | manifest `os_min_version = 1.0.0`，文档注明建议 1.1.8+ |
| 8 | 图标为占位 | 现为几何占位图 | 发布前替换正式图标 |

---

## 9. 参考

- 飞牛开发者文档：https://developer.fnnas.com/docs/
- 第三方打包实践：[conversun/fnos-apps](https://github.com/conversun/fnos-apps)
- dsh 上游：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)
