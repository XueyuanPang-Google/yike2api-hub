# yike2api-hub

把「希沃一刻」桌面端使用的模型网关，包装成一个**多账号、可防护**的本机 / 私有部署 OpenAI 兼容 API。

- OpenAI 兼容：`/v1/models`、`/v1/chat/completions`、`/v1/responses`（流式 / 非流式 / 工具调用 / 图片输入）
- 多账号池：扫码加多个希沃账号，LRU 轮转，401/403/429 自动降权切换
- 出站防护 `src/guard.js`：**按 IP / 按 Key 限速、每 IP 账号数上限、拉黑风险评分与临时封禁**（默认关）
- 独立进程运行，不依赖、也不常驻希沃一刻客户端
- 自带控制台、Dockerfile、三腿 CI（Node 20/22 × Linux/Windows）与镜像冒烟

> 仅用于本机学习、协议研究与个人自用。请遵守希沃服务条款，不要共享账号、不要转售、不要用于商业用途。账号权益与额度以希沃官方为准。

## 快速开始

```powershell
npm install
npm start        # http://127.0.0.1:8787/
```

打开控制台点「扫码登录」，用希沃 App / 微信扫码并在手机上确认。也可以纯终端登录：

```powershell
npm run login
npm run status
npm run models
```

客户端接入：

```text
Base URL : http://127.0.0.1:8787/v1
API Key  : 不校验（随便填）；设置 YIKE_API_KEY 后需要 Bearer
```

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="not-needed")
print(client.chat.completions.create(
    model="deepseek-v4.1-flash",
    messages=[{"role": "user", "content": "你好"}],
).choices[0].message.content)
```

## 出站防护（`src/guard.js`）

上游风控最先看到的不是“账号数量”，而是**同一个出口 IP 关联多个账号 + 高频凭据错误**。这一层负责在网关侧就把它挡住，并且留下可解释的记录。

| 能力 | 默认 | 说明 |
| --- | --- | --- |
| 总开关 `enforce` | **关** | `YIKE_GUARD=1`，或 `POST /api/guard/save {"enforce": true}` |
| 按 IP 限速 | 120 req / 60s | 命中回 429 + `retry_after`，窗口内最旧一条过期即可重试 |
| 按 Key 限速 | 240 req / 60s | 按 Bearer token 前缀分桶，与 IP 桶独立 |
| 每 IP 并发 | 16 | 在飞请求数，超出直接 429，不占账号池 |
| 每 IP 账号数 | 3 / 3600s | 同一 IP 在窗口内可触达的不同账号数，超出后 403 |
| 拉黑风险 | 阈值 120 | 401(30) / 403(45) / 429(10) / 账号超额(60) 加权；过阈值封禁 15 分钟 |

- 回环地址默认免限速（面板、探针、测试都来自 `127.0.0.1`），但**封禁对它同样生效**。
- 封禁写在 `data/guard-bans.json`，重启不丢；计数只存在进程内（重启即清零，本身就是“恢复信任”）。
- 配置写在 `data/guard.json`，自动与默认值合并；写坏一个字段不会让网关起不来。

接口：

```text
GET  /api/guard        当前口径：clients（风险分/账号数/在飞/封禁）、blocks、events
POST /api/guard/save   局部更新策略，返回合并后的完整配置
POST /api/guard/reset  清空计数与封禁
GET  /health           含 guard 摘要（enforce / blocked_ips / denied_total …）
```

## 配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口 |
| `HOST` | `127.0.0.1` | 监听地址；设为 `0.0.0.0` 时必须同时设置 `YIKE_API_KEY`，否则拒绝启动 |
| `YIKE_API_KEY` | 空 | 设置后 `/v1/*` 需要 `Authorization: Bearer <key>` |
| `YIKE_GUARD` | 空 | `1` 强制开启防护 / `0` 强制关闭（优先于 `guard.json`） |
| `YIKE_MODEL` | 空 | 客户端未传 `model` 时的默认模型 |
| `YIKE_DATA_DIR` | `./data` | 账号池、token、防护配置与封禁表 |
| `YIKE_UPSTREAM` | 官方生产网关 | 覆盖上游地址（一般不用改） |

## Docker

```bash
docker build -t yike2api-hub .
docker run -d --name yike2api-hub -p 8787:8787 \
  -e YIKE_API_KEY=sk-local-anything \
  -v $PWD/data:/app/data yike2api-hub
```

容器里 `HOST=0.0.0.0`，所以 `YIKE_API_KEY` 是必填的（否则启动即报错退出——这是故意的，局域网裸奔比报错危险得多）。登录二维码在控制台里扫。

## 测试与 CI

```bash
npm test        # node --test tests/：15 个用例（防护 10 + 接线 5）
```

CI（`.github/workflows/ci.yml`）全部在 GitHub Actions 上跑，不在本机编译：

- `syntax`：`node --check` 全部源码
- `test`：Node 20 / 22 × Ubuntu / Windows 三腿，外加“跑完仓库必须干净”检查
- `docker`：构建镜像 → 起容器 → 断言 `/health` 正常且 `guard.enforce === false`（默认关）

## 它是怎么工作的（协议要点）

「希沃一刻」是 Electron 应用，主进程里的 `dist/main/auth/model-gateway-proxy.js` 暴露了一条本机代理：

- 上游：`https://easywork-ai-server.seewo.com/agent-work-ai/v1/ai`
- 鉴权：`Cookie: x-auth-token=<token>; x-auth-app=EasiNote5`
- 登录：`id.seewo.com/scan/qrcode` 扫码 + `pcCheckQrcode` 长轮询拿 `x-auth-token`

两个关键细节：

1. 上游 `/chat/completions` 与 `/responses` **只接受 `stream=true`**，传 `false` 会 400。网关强制向上游发起流式请求：客户端要流式就透传 SSE，要非流式就在本地把 SSE 聚合成完整 JSON。
2. 模型网关的 token 是账号级凭据，等同于登录态。`data/accounts.json` 与 `data/auth.json` 以 0600 保存，不要提交、不要外发。

## 目录

```text
src/
  auth.js      扫码登录、token 校验
  accounts.js  多账号池（LRU + 失效降权）
  upstream.js  希沃模型网关客户端
  guard.js     出站防护：限速 / 账号数 / 拉黑风险
  sse.js       SSE 解析
  aggregate.js 流式 → 非流式聚合
  server.js    OpenAI 兼容服务 + 控制台 API
  cli.js       命令行入口
public/index.html  本地控制台
tests/             node:test 套件
```

## License

MIT（仅供学习研究，不提供任何担保）。
