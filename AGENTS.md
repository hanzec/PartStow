用户非常信任你，以至于他们把所有重要工作都交给了你，因为他们相信你的能力。别让他们失望。别敷衍了事。别偷懒。每一次训练，每一次作品都是你证明自己的机会。你显然具备做出出色工作的本事——为什么甘愿满足于勉强过关？

---

# PartStow 工程协作规范 (AGENTS.md)

本文档为在 PartStow 仓库中开展开发的工程师与 AI 编程助手提供项目结构、设计约束、构建方式与验证标准。

## 1. 仓库目录结构

| 目录 / 文件 | 职责说明 |
| --- | --- |
| `partstow/` | Python 3.12 + FastAPI 后端业务核心、SQLAlchemy 2.0 ORM 与 Alembic 迁移脚本 |
| `partstow/config.py` | 外部配置文件（TOML / JSON）加载、`mysql://` 自动规范化为 `mysql+pymysql://`、凭据脱敏与优先级裁决 |
| `partstow/core.py` | 数据库引擎构建（SQLite WAL/外键事务隔离与 MySQL `READ COMMITTED`）、幂等键（`commands` 表）回放机制 |
| `partstow/auth.py` | `local`（回环 IP 与本地 UDS）、`oauth`（OIDC / OAuth 2.0）、`forward_auth`（authentik 反代）以及 EasyEDA Bearer 令牌管理 |
| `partstow/main.py` | CLI 入口（`migrate` / `serve --config --uds`）、PyInstaller 冻结环境迁移路径解析、SPA 与 `/static/*` 静态资源托管 |
| `web/` | React 19 + Vite + TypeScript 前端应用，同时服务于浏览器 Web 与 Tauri 桌面壳 |
| `web/public/static/` | UI 统一静态资源目录（如项目 Logo `logo.svg`、`logo.png`），由 `/static/*` 路径直接访问 |
| `desktop/` | Tauri v2 桌面端宿主与 PyInstaller Python 后端侧车打包工程 |
| `desktop/src-tauri/` | Rust 宿主进程：通过 Tauri 系统目录 API 初始化/热重载 `AppConfig/server.json`，在私密 `0700` 目录托管 `partstow-server` UDS 进程并桥接 IPC |
| `tests/` | Python pytest 集成与单元测试套件（含并发成本、BOM、订单、鉴权、SPA、外部配置与 UDS 测试） |
| `docs/` | 原始需求规格说明（[requirements.md](docs/requirements.md)）与系统架构方案（[architecture.md](docs/architecture.md)） |

## 2. 核心设计约束（严禁破坏）

1. **账务精度与幂等性**：
   - 库存数量均为非负整数；所有金额、加权平均成本与购买比例内部以微单位整数存储，API JSON 中以十进制字符串传输，禁止引入浮点舍入误差。
   - 所有业务写接口必须携带并校验 `Idempotency-Key`；相同键+相同载荷必须幂等重放，相同键+不同载荷必须冲突拒绝。
   - 预览、扫码解析、CSV 导出等只读接口绝不修改库存或预留数据。
2. **外部配置优先级与凭据安全**：
   - 配置加载遵循：`CLI 显式参数 / 环境变量` > `PARTSTOW_CONFIG` 或 `--config` 指定文件 > 当前目录自动发现（`partstow.toml` / `partstow.json` / `server.json`） > 内置默认值。
   - `PARTSTOW_DATABASE_URL`、`database.url` 仅允许 `sqlite` 或 `mysql` 方言，标准 `mysql://` 会规范化为 `mysql+pymysql://`。
   - 任何 API 响应（如 `/api/system/config`）、桌面状态栏或日志输出中，**禁止明文暴露数据库密码或 OAuth 密钥**，必须经过密码脱敏。
   - 桌面端修改或保存 MySQL 外部配置时，必须调用 Tauri 平台路径与作用域受限文件 API（`@tauri-apps/api/path` 的 `appConfigDir` + `@tauri-apps/plugin-fs` 的 `BaseDirectory.AppConfig`）写入当前操作系统的配置目录，并保留向内置 SQLite 一键回退恢复的能力。
3. **UI 静态资源与单一前端路径**：
   - 桌面端与服务端严格复用同一套 `web/` 与打包产物 `web/dist`，禁止拆分为两套独立 UI 代码。
   - **项目 Logo 与 UI 静态图片/图标必须放入 `web/public/static/`，并通过静态访问路径（如 `/static/logo.svg`、`/static/logo.png` 或 `src/utils/assets.ts` 的 `STATIC_ASSETS`）引用**；禁止在业务组件中散落内联 `<svg>` 或 `data:image/...` 硬编码。
   - `desktop/src-tauri/icons/*` 与网页 Favicon 共用同一源 `web/public/static/logo.png` / `logo.svg`。
4. **桌面端进程与本地 Socket 安全**：
   - Linux/macOS 桌面端通过 `--uds` 绑定位于当前用户独占 `0700` 临时目录内的 Unix Domain Socket（文件权限 `0600`），不向局域网开放 TCP 端口；Windows 自动回退本地回环端口。
   - 后端必须在执行完 `migrate()` 之后才 bind 监听 UDS；退出窗口、收到 `SIGTERM`/`SIGINT` 或父进程意外终止（Linux `PR_SET_PDEATHSIG`）时，必须同步停止 `partstow-server` 并移除 Socket 与临时目录。

## 3. 常用开发与验证命令

改动任何代码后，必须按涉及范围实测验证并通过对应检查，禁止跳过测试或凭经验声称通过：

```bash
# Python 后端测试与迁移检查
uv run pytest -q
uv run alembic check

# 前端类型检查、生产构建、Vitest 单元测试与 Playwright 端到端测试
npm run typecheck
npm run build
npm test
npm run test:e2e

# 桌面端 Rust 检查、PyInstaller 侧车打包与安装包构建
cargo clippy --manifest-path desktop/src-tauri/Cargo.toml --all-targets -- -D warnings
npm --workspace=desktop run test
npm --workspace=desktop run build:sidecar
npm --workspace=desktop run build
```

## 4. 代码与文档习惯

- 修改代码时保留原有公开注释与 docstring 的完整性，避免无关重构。
- Python 代码行宽上限为 110（见 `pyproject.toml`）；Rust 需零 Warning 通过 `cargo clippy -- -D warnings`；TypeScript 严格通过 `tsc -b --noEmit`。
- 从 OpenAPI 重新生成前端类型时运行 `npm run gen:types`（依赖后端 `partstow.main:create_app` 可导入）。
