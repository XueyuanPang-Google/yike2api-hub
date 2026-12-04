"""希沃（yike）出口的账号模型：地址、路径、Cookie 头、请求体收敛。

这个套件不联网、不读凭据文件，只钉住「把 WorkBuddy 的形状换成希沃」的四件事：

  1. `Account.chat_base_url()` / `chat_path()` 指向希沃的 /v1/ai；
  2. 出站头只有 `Cookie: x-auth-token=...; x-auth-app=EasiNote5`，不带任何
     WorkBuddy 身份头；
  3. `build_upstream_body()` 只保留 OpenAI 白名单字段并**强制 stream=true**
     （希沃传 false 会回 400）；
  4. 账号池能从一个 realm=yike 的凭证档加载出账号，并认为它可用。

    python tests/_test_yike_accounts.py
"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import yk_accounts as A
import yk_yike as Y


def yike_account(**overrides):
    data = {
        "uid": "yike-1001",
        "accessToken": "abc123def456",
        "realm": "yike",
        "source": "yike-qr",
        "enabled": True,
        "nickname": "测试老师",
        "domain": "easywork-ai-server.seewo.com",
        "platform": "Yike",
        "expiresAt": 4102444800,
    }
    data.update(overrides)
    return A.Account(data)


class RealmConfigTests(unittest.TestCase):
    def test_yike_realm_config(self):
        cfg = A.get_realm_config("yike")
        self.assertEqual(cfg["chat_upstream"], Y.BASE)
        self.assertEqual(cfg["chat_path"], "/chat/completions")
        self.assertFalse(cfg["has_checkin"])

    def test_account_points_at_yike(self):
        account = yike_account()
        self.assertEqual(account.chat_base_url(), Y.BASE)
        self.assertEqual(account.chat_path(), "/chat/completions")


class HeaderTests(unittest.TestCase):
    def test_cookie_only(self):
        account = yike_account()
        headers = account.headers(purpose="chat")
        self.assertEqual(headers["Cookie"],
                         "x-auth-token=abc123def456; x-auth-app=EasiNote5")
        self.assertEqual(headers["x-auth-app"], "EasiNote5")
        self.assertEqual(headers["Accept"], "text/event-stream, application/json")
        # 不能混进 WorkBuddy 的身份头：那会让请求既不像希沃客户端，
        # 又把账号和设备串到一起。
        for name in ("X-Device-Token", "X-Machine-ID", "X-Session-ID",
                     "X-Product", "Authorization"):
            self.assertNotIn(name, headers)


class BodyTests(unittest.TestCase):
    def test_forces_stream_and_drops_workbuddy_fields(self):
        payload = {
            "model": "deepseek-v4.1-flash",
            "messages": [{"role": "user", "content": "hi"}],
            "stream": False,
            "temperature": 0.3,
            "thinking": {"type": "enabled"},
            "cache_retention": "long",
            "metadata": {"x": 1},
            "conversation": {"id": "c1"},
        }
        body = Y.chat_body(payload)
        self.assertIs(body["stream"], True)
        self.assertEqual(body["model"], "deepseek-v4.1-flash")
        self.assertEqual(body["temperature"], 0.3)
        for dropped in ("thinking", "cache_retention", "metadata", "conversation"):
            self.assertNotIn(dropped, body)

    def test_passthrough_keeps_tools(self):
        payload = {
            "model": "volc-glm-5.3",
            "messages": [{"role": "user", "content": "weather?"}],
            "tools": [{"type": "function",
                       "function": {"name": "get_weather", "parameters": {}}}],
            "tool_choice": "auto",
        }
        body = Y.chat_body(payload)
        self.assertIn("tools", body)
        self.assertEqual(body["tool_choice"], "auto")


class PoolTests(unittest.TestCase):
    def test_pool_loads_yike_account(self):
        with tempfile.TemporaryDirectory(prefix="yk-accounts-") as directory:
            import json
            path = os.path.join(directory, "yike-1001.json")
            with open(path, "w", encoding="utf-8") as handle:
                json.dump({
                    "uid": "yike-1001",
                    "accessToken": "abc123def456",
                    "realm": "yike",
                    "source": "yike-qr",
                    "enabled": True,
                    "nickname": "测试老师",
                    "domain": "easywork-ai-server.seewo.com",
                    "platform": "Yike",
                    "expiresAt": 4102444800,
                }, handle, ensure_ascii=False)
            pool = A.AccountPool(directory)
            accounts = pool.load()
            self.assertEqual(len(accounts), 1)
            loaded = accounts[0]
            self.assertEqual(loaded.realm, "yike")
            self.assertEqual(loaded.chat_base_url(), Y.BASE)


if __name__ == "__main__":
    unittest.main()
