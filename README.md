<div align="center">
  <img src="web/public/static/logo.svg" alt="PartStow Logo" width="76" height="76" />
  <h1>PartStow</h1>
  <p>面向立创 EDA 专业版与立创商城生态的电子元件库存、移动加权平均成本、BOM 备料、领退料及 PCB / 钢网资产台账系统</p>
</div>

PartStow 由 **Python 3.12 + FastAPI 后端**、**React + TypeScript 统一界面（浏览器端与 Tauri v2 桌面端共用）** 以及 **EasyEDA Pro 插件接入接口** 组成。交互式 API 文档位于 `/docs`，OpenAPI 契约位于 `/openapi.json`。[需求文档](docs/requirements.md) · [技术方案](docs/architecture.md) · [协作规范](AGENTS.md)

---

## 目录导航

- [快速启动（服务端 / 网页模式）](#快速启动服务端--网页模式)
- [外部配置文件说明](#外部配置文件说明)
- [静态资源与项目 Logo 访问路径](#静态资源与项目-logo-访问路径)
- [数据库与身份认证](#数据库与身份认证)
- [桌面端应用（内置后端 + 本地 Socket）](#桌面端应用内置后端--本地-socket)
- [核心业务接口](#核心业务接口)
- [开发构建与全量验证](#开发构建与全量验证)

---

## 快速启动（服务端 / 网页模式）

需要 Python 3.12+、uv 以及 Node.js 22+：

```bash
# 1. 安装前后端依赖并构建 Web 前端（产物输出至 web/dist/）
uv sync --locked --extra test
npm install
npm run build

# 2. 启动后端服务（自动执行 Alembic 数据库迁移并托管界面与 API）
uv run partstow serve
```

服务默认监听 `http://127.0.0.1:8765`，在当前目录初始化 `partstow.db`：
- 浏览器访问 `http://127.0.0.1:8765/` 打开网页台账界面（添加 `?desktop=1` 可预览桌面端壳层视图）。
- 访问 `http://127.0.0.1:8765/docs` 查看交互式 OpenAPI 接口文档。

接口连通与首次收货验证（每笔写入须附带唯一 `Idempotency-Key`，网络超时重试复用原键和载荷）：

```bash
curl -fsS http://127.0.0.1:8765/health
curl -fsS http://127.0.0.1:8765/api/parts \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: first-part' \
  -d '{"sku":"C25804","name":"10 kΩ 电阻","location":"A-01"}'
curl -fsS http://127.0.0.1:8765/api/parts/1/receive \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: first-receipt' \
  -d '{"quantity":100,"unit_price":"0.015","supplier":"立创商城","source":"采购单 001"}'
```

---

## 外部配置文件说明

服务端支持使用统一的外部配置文件（支持 **TOML** 或 **JSON**）集中配置数据库连接、监听参数及鉴权方式。

### 配置加载优先级

1. 环境变量显式覆写（如 `PARTSTOW_DATABASE_URL`、`PARTSTOW_AUTH_MODE`、`PARTSTOW_WEB_DIR` 等）
2. 命令行参数 `--config <path>` 或环境变量 `PARTSTOW_CONFIG=<path>`
3. 当前工作目录自动发现（依次查找 `partstow.toml`、`partstow.json`、`server.json`）
4. 内置默认配置（SQLite `./partstow.db`、本地免登录模式 `local`、`127.0.0.1:8765`）

### 配置示例（`partstow.toml` / `server.json`）

```toml
[database]
# 标准数据库连接字符串（同时兼容 sqlite:///...、mysql://... 与 mysql+pymysql://...）
url = "mysql://partstow:your_password@127.0.0.1:3306/partstow?charset=utf8mb4"

[server]
host = "127.0.0.1"
port = 8765
# uds = "/run/partstow/api.sock"

[auth]
mode = "local"
eda_origins = ["https://pro.lceda.cn"]
```

等价 JSON 格式（桌面端默认生成与读写此格式）：

```json
{
  "database": {
    "url": "mysql+pymysql://partstow:your_password@127.0.0.1:3306/partstow?charset=utf8mb4"
  },
  "auth": {
    "mode": "local"
  }
}
```

```bash
uv run partstow migrate --config ./partstow.toml
uv run partstow serve --config ./partstow.toml
```

---

## 静态资源与项目 Logo 访问路径

前端静态资源与项目品牌标识统一存放在 `web/public/static/`，构建后发布到 `web/dist/static/`，在 Vite 开发服务器、FastAPI `partstow serve` 与 Tauri 桌面端中均通过统一静态路径访问：

| 静态访问 URL | 源文件位置 | 用途 |
| --- | --- | --- |
| `/static/logo.svg` | `web/public/static/logo.svg` | 全局网页/桌面端品牌 Logo（`<BrandLogo />`）与浏览器 SVG Favicon |
| `/static/logo.png` | `web/public/static/logo.png` | 512×512 PNG Logo、网页备用 Favicon 及桌面端多尺寸应用图标生成源 |

- React 组件通过 [web/src/utils/assets.ts](web/src/utils/assets.ts) 与 [BrandLogo.tsx](web/src/components/BrandLogo.tsx) 引用 `/static/logo.svg`。
- FastAPI 在 [partstow/main.py](partstow/main.py) 中直接响应 `/static/*` 文件请求，并对不存在的 `/static/*` 路径返回 `404`。

---

## 数据库与身份认证

| 配置项 | 用法说明 |
| --- | --- |
| SQLite | 默认连接 `sqlite:///./partstow.db`。生产部署可通过配置文件或 `PARTSTOW_DATABASE_URL` 指定绝对路径（如 `sqlite:////data/partstow.db`） |
| MySQL | 支持标准 `mysql://` 或 `mysql+pymysql://` 连接串（后端自动规范化驱动为 `mysql+pymysql`）。推荐使用 MySQL 8.4（InnoDB、`utf8mb4`）；密码含特殊字符时须进行 URL 编码 |
| 本地免登录 (`local`) | 仅接受同机回环 IP 或本地 Unix Domain Socket 连接，无需额外认证服务 |
| OIDC / OAuth 2.0 (`oauth`) | 配置 `public_url`（HTTPS）、`oauth_client_id`、`oauth_client_secret`、至少 32 位 `session_secret`、`oauth_allowed_subjects` 以及 `oidc_issuer`（或 `oauth_authorize_url` / `oauth_token_url` / `oauth_userinfo_url`） |
| authentik 反代 (`forward_auth`) | 配置 HTTPS `public_url` 与受信任反代 CIDR `trusted_proxies`。反代将 `/api/eda/` 交给插件令牌验证，其余路径由 outpost 验证并透传 `X-authentik-uid` |

网页端管理员可在登录后调用 `POST /api/auth/plugin-tokens` 签发带作用域（`inventory:read`、`bom:write`）的 EasyEDA Pro 插件 Bearer 令牌，或随时通过 `DELETE /api/auth/plugin-tokens/{id}` 吊销。

---

## 桌面端应用（内置后端 + 本地 Socket）

桌面客户端位于 [desktop/](desktop)，基于 **Tauri v2** 构建，并与服务端网页完全共享同一套 `web/` 前端代码，额外提供窗口化适配与本地隔离运行能力：

1. **随应用启动的内置 Python 后端**：
   - 使用 [build_sidecar.py](desktop/scripts/build_sidecar.py) 通过 PyInstaller 将 `partstow` 服务及 Alembic 迁移脚本打包为单文件侧车 `partstow-server`（打包于安装包的 `externalBin`）。
2. **本地 Socket 私有通信**：
   - **Linux / macOS**：Tauri 在独占 `0700` 临时目录下创建 `0600` 权限的 Unix Domain Socket，并以 `--uds` 启动侧车；前端请求通过 Rust Tauri IPC（[`api_request`](desktop/src-tauri/src/lib.rs)）经 UDS 转发，不在本机暴露任何 TCP 端口。
   - **Windows**：自动回退为本地 `127.0.0.1` 随机空闲回环端口通信。
   - 窗口关闭、`SIGTERM`/`SIGINT` 或异常退出时自动优雅关闭 `partstow-server` 并清理临时 Socket 目录。
3. **跨平台系统配置目录写入 MySQL 配置**：
   - 桌面端启动时，由 Rust 通过 Tauri `app.path().app_config_dir()` 与 `app_data_dir()` 在系统配置目录初始化 `server.json`（权限 `0600`），默认指向系统数据目录中的 `partstow.db`。
   - 当用户在「设置与插件 → 外部配置文件与数据库连接」中配置外部 MySQL 时，前端直接调用 Tauri 官方 API `@tauri-apps/api/path`（`appConfigDir`）与 `@tauri-apps/plugin-fs`（`BaseDirectory.AppConfig`）将连接串写入当前平台的系统配置目录：
     - **Linux**：`~/.config/dev.partstow.desktop/server.json`
     - **macOS**：`~/Library/Application Support/dev.partstow.desktop/server.json`
     - **Windows**：`%APPDATA%\dev.partstow.desktop\server.json`
   - 保存后自动触发后端热重启并校验迁移；若 MySQL 不可达，支持在设置页或启动故障页一键回退回内置 SQLite。
4. **桌面 UI 交互适配**：
   - 自定义无边框标题栏（窗口拖拽、最小化/最大化/还原/关闭，以及**后退 / 前进 / 软刷新**导航与 `Alt+←` / `Alt+→` / `F5` 快捷键）、锁高视口滚动区、系统原生 CSV 保存对话框与实时底部状态栏。

```bash
# 开发与打包命令
npm --workspace=desktop run build:sidecar   # 构建 PyInstaller 独立 Python 侧车
npm --workspace=desktop run dev             # 启动桌面端实时热更新开发
npm --workspace=desktop run build           # 全量构建侧车、前端及桌面端安装包
```

---

## 核心业务接口

| 模块 | 主要路径 | 说明 |
| --- | --- | --- |
| 订单与扫码收货 | `/api/orders/import/preview`、`/api/orders/import`、`/api/scan/resolve`、`/api/orders/{id}/receipts` | 商城 CSV 解析、补价/零元确认、连续扫码匹配入库 |
| 元件库存与盘点 | `/api/inventory/summary`、`/api/parts`、`/api/parts/{id}/movements`、`/api/parts/{id}/receipts/{rid}/correct-price` | 实时可用量、移动加权平均成本核算、差额调价与盘点 |
| 项目与 BOM | `/api/projects`、`/api/projects/{id}/versions`、`/api/projects/{id}/versions/{vid}/bom-snapshots`、`/api/eda/*` | 版本演进、BOM 快照差异对比与待映射修复 |
| 备料与领退料 | `/api/material-plans/preview`、`/api/batches`、`/api/batches/{id}/reserve`、`/api/batches/{id}/issues`、`/api/batches/{id}/return`、`/api/batches/{id}/purchase.csv` | 批前调整、一键预留、整批领料、按原单冲回与缺口 CSV 导出 |
| PCB 与钢网资产 | `/api/projects/{id}/versions/{vid}/assets` | PCB 打样与跨版本复用钢网的独立造价与使用次数台账 |
| 系统运行状态 | `/health`、`/api/system/config`、`/api/auth/me` | 数据库探活、脱敏配置与当前认证上下文查看 |

---

## 开发构建与全量验证

```bash
uv run pytest -q                                                                         # Python 后端单元测试与集成测试
uv run alembic check                                                                     # 检查模型与数据库迁移一致性
npm run typecheck                                                                        # TypeScript 类型检查
npm test                                                                                 # Vitest 前端组件与 Tauri IPC 测试
npm run test:e2e                                                                         # Playwright 无头浏览器端到端测试
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings   # Rust 代码静态检查
npm --workspace=desktop run test                                                         # Rust UDS HTTP/1.1 与配置管理单元测试
```

测试默认使用独立隔离的临时 SQLite 数据库；如需针对 MySQL 验证迁移与事务隔离，可将临时空测试库连接写入 `PARTSTOW_TEST_DATABASE_URL`（库名须以 `_test` 结尾）后再运行 `uv run pytest -q`。
