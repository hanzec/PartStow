# PartStow

PartStow 的 Python 后端管理立创元件库存与移动加权平均成本，按项目版本统计实际用料，并独立管理 PCB 和钢网资产。网页客户端和 EasyEDA Pro 插件可使用同一服务。交互式 API 文档位于 `/docs`，机器可读的 OpenAPI 契约位于 `/openapi.json`。[需求文档](docs/requirements.md) · [技术方案](docs/architecture.md)

## 本机启动

使用 Python 3.12 或更高版本和 uv，在仓库根目录运行：

```bash
uv sync --locked --extra test
uv run partstow serve
```

服务默认监听 `127.0.0.1:8765`，在当前工作目录创建 `partstow.db`，启动时执行 Alembic 迁移。可在同机访问 `http://127.0.0.1:8765/docs` 并试用接口。以下命令可验证连接和首次入库。将第二个业务请求路径中的 `1` 替换为创建 SKU 时返回的 ID。

```bash
curl -fsS http://127.0.0.1:8765/health
curl -fsS http://127.0.0.1:8765/api/parts \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: first-part' \
  -d '{"sku":"C25804","name":"10 kΩ 电阻","location":"A-01"}'
curl -fsS http://127.0.0.1:8765/api/parts/1/receive \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: first-receipt' \
  -d '{"quantity":100,"unit_price":"0.015","supplier":"立创商城","source":"采购单 001"}'
```

这笔收货的库存金额为 1.50 元。每笔业务写入使用新的 `Idempotency-Key`，网络超时重试时沿用本笔的键和载荷。金额在 JSON 中以十进制字符串传输，元件数量为整数。预览、扫码识别和导出都不会扣库存。

## 数据库与认证

| 配置 | 用法 |
| --- | --- |
| SQLite | 默认连接为 `sqlite:///./partstow.db`。需要固定数据位置时，通过 `PARTSTOW_DATABASE_URL` 指定绝对路径，如 `sqlite:////data/partstow.db` |
| MySQL | 将 `PARTSTOW_DATABASE_URL` 配置为实际的 SQLAlchemy `mysql+pymysql` 连接 URL，使用 MySQL 8.4、InnoDB 和 utf8mb4 数据库。部署账号需能执行迁移，密码中的特殊字符须 URL 编码 |
| 本地免登录 | `PARTSTOW_AUTH_MODE=local`，仅接收同机回环连接。无需其他服务 |
| OIDC / OAuth 2.0 | `PARTSTOW_AUTH_MODE=oauth`，提供实际 HTTPS 站点源 `PARTSTOW_PUBLIC_URL`、`PARTSTOW_OAUTH_CLIENT_ID`、`PARTSTOW_OAUTH_CLIENT_SECRET`、至少 32 字符的 `PARTSTOW_SESSION_SECRET` 及逗号分隔的 `PARTSTOW_OAUTH_ALLOWED_SUBJECTS`。OIDC 配置 `PARTSTOW_OIDC_ISSUER`；纯 OAuth 2.0 配置 `PARTSTOW_OAUTH_AUTHORIZE_URL`、`PARTSTOW_OAUTH_TOKEN_URL`、`PARTSTOW_OAUTH_USERINFO_URL`，需要时设置 `PARTSTOW_OAUTH_SUBJECT_FIELD` 和 `PARTSTOW_OAUTH_SCOPE` |
| authentik Forward Auth | `PARTSTOW_AUTH_MODE=forward_auth`，配置 HTTPS 的 `PARTSTOW_PUBLIC_URL` 和逗号分隔的代理地址或 CIDR `PARTSTOW_TRUSTED_PROXIES`。反向代理保留原始 Host，清除客户端提供的身份头，仅将已由 outpost 验证的 `X-authentik-uid` 传给后端 |

OAuth 登录入口为 `/api/auth/login`，在提供方登记的回调为站点源加 `/api/auth/callback`。网页写请求使用同源上下文。Forward Auth 部署只向受信反代开放后端，代理将专用 `/api/eda/` 路由交给 PartStow 验证插件令牌，其余路径经过 outpost。

每个插件在网页身份下调用 `POST /api/auth/plugin-tokens`，首次响应给出令牌。插件携带 `Authorization: Bearer <token>`，作用域为 `inventory:read` 和 `bom:write`；可按需要仅授予其中之一。撤销使用 `DELETE /api/auth/plugin-tokens/{id}`。需要跨域的客户端将真实来源加入 `PARTSTOW_EDA_ORIGINS`（逗号分隔）。

## 业务入口

| 流程 | 调用顺序与结果 |
| --- | --- |
| 订单与扫码收货 | `/api/orders/import/preview` 核对列和价格，`/api/orders/import` 确认订单。可传 `csv_text` 或 `csv_base64` 加编码。`/api/scan/resolve` 匹配 SKU 及待收行，`/api/orders/{id}/receipts` 确认实收后更新库存 |
| 项目、版本、BOM | 在 `/api/projects` 和 `/api/projects/{id}/versions` 创建项目和版本。选定版本后提交 `bom-snapshots`，核对装配变体、DNP 和待映射行。插件通过 `/api/eda/projects` 查项目，然后选择版本和批次 |
| 备料与采购 | `/api/material-plans/preview` 按快照及套数或已有批次测算可用量和缺口。`POST /api/batches` 创建批次，`GET /api/batches/{id}/purchase.csv` 下载带 UTF-8 BOM 的采购清单 |
| 领退料 | 在 `/api/batches/{id}/reserve` 预留，`issue` 领一种元件，`issues` 整批领用多种元件，`return` 按原领料冲回。版本用量与成本通过 `/api/projects/{id}/usage?version_id=…` 查询 |
| 采购和库存明细 | `/api/inventory/summary` 查看总库存、可用量和账面金额，`/api/parts` 搜索 SKU，`/api/parts/{id}/movements` 追溯收货、领退料与盘点。库存均价按记账金额与实存数量计算 |
| PCB 和钢网 | `/api/projects/{id}/versions/{version_id}/assets` 建立资产 SKU 并查看版本资产。按资产登记收货、领用、兼容版本和报废。资产金额字段 `paid_minor` 使用最小货币单位，人民币 50 元填 5000。复用钢网时只登记使用次数 |

手工收货或期初入库录错价格时，可在原流水的 `correct-price` 端点提交更正金额与原因。服务会追加可追溯的差额流水。原单之后已领料或盘亏，以及涉及订单行分摊金额的收货，均返回冲突，保护已经确认的项目成本。

## 开发验证

```bash
uv run pytest -q
uv run partstow migrate
uv run alembic check
```

测试默认使用独立的临时 SQLite 数据库。使用 MySQL 时，将 **专用空测试数据库** 的连接 URL 写入 `PARTSTOW_TEST_DATABASE_URL` 后运行同一个测试命令。库名须以 `_test` 结尾；测试会迁移、清理并移除该库中的测试表。生产和开发连接使用的是另一变量 `PARTSTOW_DATABASE_URL`。

认证测试使用测试身份提供方完成授权码交换与签名验证。实际商城 CSV、料袋标签、用户部署的身份服务和 EasyEDA Pro 客户端需要使用各自的真实样本联调。
