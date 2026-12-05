"""希沃一刻（Seewo Yike）上游适配。

Yike 网关的账号/对话/目录都绑在 OAuth/JWT 与 /v2/* 上；希沃是另一套：

    BASE = https://easywork-ai-server.seewo.com/agent-work-ai/v1/ai
    鉴权 = Cookie: x-auth-token=<token>; x-auth-app=EasiNote5
    目录 = GET  BASE/models
    对话 = POST BASE/chat/completions        （**只接受 stream=true**）
    响应 = POST BASE/responses                （同样只接受 stream=true）
    登录 = GET  https://id.seewo.com/scan/qrcode?oriSys=seewo-easywork&type=text
           轮询 https://id.seewo.com/scan/pcCheckQrcode?type=long（Cookie qrkey=...）
    校验 = GET  https://edu.seewo.com/api/v1/auth/users/info（x-auth-token）

这个模块只做协议本身；账号池、看板、限速、用量都沿用网关既有的实现。
"""
import json
import ssl
import time
import urllib.request

REALM = "yike"
BASE = "https://easywork-ai-server.seewo.com/agent-work-ai/v1/ai"
IDENTITY = "https://id.seewo.com"
SERVICE = "https://edu.seewo.com"
APP_CODE = "seewo-easywork"
CLIENT_APP = "EasiNote5"
CLIENT_UA = "Yike/1.0.1.3167 (Windows NT 10.0; Win64; x64)"

#: 交给希沃的字段白名单。Yike 专有的 conversation/metadata/cache_retention
#: 之类一律不转发：希沃不认识它们，而且会把请求形状带偏。
PASSTHROUGH = (
    "model", "messages", "tools", "tool_choice", "temperature", "top_p",
    "max_tokens", "max_completion_tokens", "stop", "presence_penalty",
    "frequency_penalty", "seed", "response_format", "reasoning_effort",
    "parallel_tool_calls", "input", "instructions", "previous_response_id",
    "text", "truncation", "user", "stream_options",
)


_TLS_CONTEXT = None


def _ssl_context():
    """系统 CA 校验 + 关闭 OpenSSL 3.x 的 X509_STRICT。

    希沃的证书链里有一个 CA 没把 Basic Constraints 标 critical；OpenSSL 3.5+
    在 strict 模式下会直接拒绝（Node/Windows 不校这一条）。这里只去掉这一条
    额外严格项，链式签名与主机名仍然照常验证，不是「跳过证书校验」。
    """
    global _TLS_CONTEXT
    if _TLS_CONTEXT is not None:
        return _TLS_CONTEXT
    context = ssl.create_default_context()
    strict = getattr(ssl, "VERIFY_X509_STRICT", 0)
    if strict:
        context.verify_flags &= ~strict
    _TLS_CONTEXT = context
    return context


def _open(url, *, method="GET", headers=None, body=None, timeout=30):
    request = urllib.request.Request(
        url, method=method,
        data=None if body is None else body.encode("utf-8"))
    for name, value in (headers or {}).items():
        request.add_header(name, value)
    return urllib.request.urlopen(request, timeout=timeout,
                                  context=_ssl_context())


def _json(url, **kwargs):
    with _open(url, **kwargs) as response:
        raw = response.read()
        status = response.status
    text = raw.decode("utf-8", "replace")
    try:
        return status, json.loads(text)
    except ValueError:
        raise ValueError("希沃返回非 JSON（HTTP %s）：%s" % (status, text[:200]))


def qr_new():
    """要一张登录二维码，返回 {qrkey, data}。"""
    status, payload = _json(
        "%s/scan/qrcode?oriSys=%s&type=text" % (IDENTITY, APP_CODE),
        headers={"Accept": "application/json"})
    data, key = payload.get("data"), payload.get("qrkey")
    if not isinstance(data, str) or not isinstance(key, str):
        raise ValueError("二维码响应格式异常")
    return {"qrkey": key, "data": data}


def qr_poll(qrkey):
    """一次长轮询：200/202 等待，201 已扫码，200+token 成功，300/501 过期。"""
    status, payload = _json(
        "%s/scan/pcCheckQrcode?type=long" % IDENTITY,
        headers={"Accept": "application/json", "Cookie": "qrkey=%s" % qrkey},
        timeout=70)
    body = payload.get("data") if isinstance(payload.get("data"), dict) else {}
    return {
        "status": int(body.get("statusCode") or status),
        "message": str(body.get("message") or ""),
        "token": body.get("token") if isinstance(body.get("token"), str) else None,
    }


def user_info(token):
    """校验 token 并返回账号资料；无效时抛 ValueError。"""
    status, payload = _json(
        "%s/api/v1/auth/users/info" % SERVICE,
        headers={
            "Accept": "application/json",
            "Cookie": "x-token=%s; x-auth-token=%s; x-auth-app=%s"
                      % (token, token, APP_CODE),
            "x-auth-app": APP_CODE,
            "x-auth-token": token,
        }, timeout=15)
    code = payload.get("error_code", payload.get("errorCode"))
    if code not in (None, 0):
        raise ValueError("登录已失效" if code in (4001, 4011) else "业务错误 %s" % code)
    data = payload.get("data")
    if not isinstance(data, dict) or data.get("uid") is None:
        raise ValueError("用户信息格式异常")
    return {
        "uid": str(data["uid"]),
        "nickname": str(data.get("nickName") or data.get("realName")
                        or data.get("username") or ""),
        "unitName": str(data.get("unitName") or ""),
        "photoUrl": str(data.get("photoUrl") or ""),
    }


def account_from_token(token, source="yike-qr"):
    """把一枚 x-auth-token 变成账号池里的凭证 dict。"""
    token = str(token or "").strip()
    if not token or any(ch in token for ch in ';"\\') or not token.isprintable():
        raise ValueError("token 格式不合法")
    info = user_info(token)
    return {
        "uid": "yike-" + info["uid"],
        "accessToken": token,
        "realm": REALM,
        "source": source,
        "enabled": True,
        "nickname": info["nickname"],
        "domain": "easywork-ai-server.seewo.com",
        "platform": "Yike",
        # 希渥 token 不是 JWT，没有可解析的 exp；给一个远期值，避免 ready()
        # 把它当成过期账号踢出池子。
        "expiresAt": 4102444800,
        "createdAt": int(time.time()),
    }


def headers(token):
    return {
        "Cookie": "x-auth-token=%s; x-auth-app=%s" % (token, CLIENT_APP),
        "x-auth-app": CLIENT_APP,
        "Accept": "text/event-stream, application/json",
        "Content-Type": "application/json",
        "User-Agent": CLIENT_UA,
    }


def models(token):
    status, payload = _json(BASE + "/models", headers={
        "Accept": "application/json", "Cookie": headers(token)["Cookie"],
        "x-auth-app": CLIENT_APP, "User-Agent": CLIENT_UA,
    }, timeout=20)
    rows = None
    if isinstance(payload, dict):
        # 实测希沃回的是 {"models": [...]}；也接受标准 OpenAI 的 {"data": [...]}。
        rows = payload.get("data")
        if not isinstance(rows, list):
            rows = payload.get("models")
    if not isinstance(rows, list):
        raise ValueError("模型目录格式异常")
    out = []
    for row in rows:
        if isinstance(row, str):
            row = {"id": row}
        if not isinstance(row, dict):
            continue
        model_id = row.get("id") or row.get("modelId")
        if not model_id:
            continue
        entry = {"id": str(model_id), "object": "model",
                 "created": row.get("created") or 0,
                 "owned_by": row.get("owned_by") or row.get("provider") or "seewo"}
        if isinstance(row.get("name"), str) and row["name"]:
            entry["name"] = row["name"]
        # 目录里的 input 是真实的模态声明（["text","image"]），能力列据此渲染；
        # 不做推断，缺字段就是不声明。
        if isinstance(row.get("input"), list):
            entry["input"] = [str(item) for item in row["input"]]
        out.append(entry)
    return out


def chat_body(payload):
    """收敛成希沃接受的请求体：只留白名单字段，并强制 stream=true。

    希沃的 /chat/completions 与 /responses 传 stream=false 会回 400
    （"当前接口仅支持 stream=true"），所以非流式的聚合必须由网关自己做。
    """
    body = {key: payload[key] for key in PASSTHROUGH if key in payload}
    body["stream"] = True
    return body
