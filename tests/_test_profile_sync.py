"""Web-console nickname sync (B6).

Run with: python _test_profile_sync.py
No upstream credentials or outbound network are used.
"""
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

_startup_dir = tempfile.TemporaryDirectory(prefix="profile-sync-")
os.environ["ACCOUNTS_DIR"] = _startup_dir.name
os.environ["YK_PROXY_USAGE_DIR"] = _startup_dir.name
sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import yk_accounts
import yk_proxy


class FakeResponse(object):
    def __init__(self, payload):
        self.payload = json.dumps(payload).encode("utf-8")

    def read(self):
        return self.payload

    def __enter__(self):
        return self

    def __exit__(self, *exc_info):
        return False


class FetchProfileTests(unittest.TestCase):
    def test_web_origin_switches_by_realm(self):
        self.assertEqual(yk_accounts.web_origin_for("cn"),
                         "https://www.yike.cn")
        self.assertEqual(yk_accounts.web_origin_for("intl"),
                         "https://www.yike.ai")
        self.assertEqual(yk_accounts.web_origin_for("global"),
                         "https://www.yike.ai")

    def test_fetch_parses_only_uid_and_nickname(self):
        captured = {}

        def fake_urlopen(req, timeout=30, proxy=""):
            captured["url"] = req.full_url
            captured["headers"] = {k.lower(): v for k, v in req.headers.items()}
            return FakeResponse({"uid": "uid-1", "nickname": "  New Nick  ",
                                 "phoneNumber": "+86-13800000000",
                                 "email": "secret@example.com"})

        account = yk_accounts.Account(
            {"uid": "uid-1", "accessToken": "tok", "realm": "cn"})
        old = yk_accounts.urlopen
        yk_accounts.urlopen = fake_urlopen
        try:
            uid, nickname = yk_accounts.fetch_account_profile(account)
        finally:
            yk_accounts.urlopen = old
        self.assertEqual((uid, nickname), ("uid-1", "New Nick"))
        self.assertNotIn("13800000000", str((uid, nickname)))
        self.assertEqual(captured["url"],
                         "https://www.yike.cn/console/account")
        self.assertEqual(captured["headers"].get("x-client-platform"), "web")
        self.assertEqual(captured["headers"].get("authorization"), "Bearer tok")

    def test_fetch_supports_code_data_wrapper(self):
        def fake_urlopen(req, timeout=30, proxy=""):
            return FakeResponse({
                "code": 0,
                "msg": "ok",
                "requestId": "req-1",
                "data": {
                    "uid": "uid-1",
                    "nickname": "  Wrapped Nick  ",
                    "phoneNumber": "+86-13800000000",
                },
            })

        account = yk_accounts.Account(
            {"uid": "uid-1", "accessToken": "tok", "realm": "cn"})
        old = yk_accounts.urlopen
        yk_accounts.urlopen = fake_urlopen
        try:
            uid, nickname = yk_accounts.fetch_account_profile(account)
        finally:
            yk_accounts.urlopen = old
        self.assertEqual((uid, nickname), ("uid-1", "Wrapped Nick"))

    def test_uid_mismatch_is_rejected(self):
        def fake_urlopen(req, timeout=30, proxy=""):
            return FakeResponse({"uid": "uid-other", "nickname": "X"})

        account = yk_accounts.Account(
            {"uid": "uid-1", "accessToken": "tok", "realm": "intl"})
        old = yk_accounts.urlopen
        yk_accounts.urlopen = fake_urlopen
        try:
            with self.assertRaises(RuntimeError):
                yk_accounts.fetch_account_profile(account)
        finally:
            yk_accounts.urlopen = old

    def test_non_object_response_is_rejected(self):
        def fake_urlopen(req, timeout=30, proxy=""):
            return FakeResponse(["not", "an", "object"])

        account = yk_accounts.Account(
            {"uid": "uid-1", "accessToken": "tok", "realm": "intl"})
        old = yk_accounts.urlopen
        yk_accounts.urlopen = fake_urlopen
        try:
            with self.assertRaises(RuntimeError):
                yk_accounts.fetch_account_profile(account)
        finally:
            yk_accounts.urlopen = old


class SyncNicknameTests(unittest.TestCase):
    def test_sync_updates_and_persists(self):
        with tempfile.TemporaryDirectory() as directory:
            account = yk_accounts.Account(
                {"uid": "uid-1", "accessToken": "tok", "realm": "cn",
                 "nickname": "Old"},
                os.path.join(directory, "uid-1.json"))
            with mock.patch.object(yk_accounts, "fetch_account_profile",
                                   return_value=("uid-1", "New Nick")):
                nickname = account.sync_nickname()
            self.assertEqual(nickname, "New Nick")
            self.assertEqual(account.nickname, "New Nick")
            with open(os.path.join(directory, "uid-1.json"), encoding="utf-8") as fh:
                stored = json.load(fh)
            self.assertEqual(stored.get("nickname"), "New Nick")

    def test_empty_nickname_is_reported_as_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            account = yk_accounts.Account(
                {"uid": "uid-1", "accessToken": "tok", "realm": "cn",
                 "nickname": "Old"},
                os.path.join(directory, "uid-1.json"))
            with mock.patch.object(yk_accounts, "fetch_account_profile",
                                   return_value=("uid-1", "")):
                with self.assertRaisesRegex(RuntimeError, "no nickname"):
                    account.sync_nickname()
            self.assertEqual(account.nickname, "Old")


class SyncProfileRouteTests(unittest.TestCase):
    def make_handler(self):
        class Handler(yk_proxy.Handler):
            def __init__(self):
                self.captured = None

            def _json(self, code, obj):
                self.captured = (code, obj)

        return Handler()

    def make_pool(self, account):
        class Pool(object):
            accounts = [account]

            def get(self, uid):
                return account if uid == account.uid else None

            def list_public(self, realm=None):
                return [account.public()]

        return Pool()

    def test_route_reports_the_new_nickname(self):
        with tempfile.TemporaryDirectory() as directory:
            account = yk_accounts.Account(
                {"uid": "uid-1", "accessToken": "tok", "realm": "cn"},
                os.path.join(directory, "uid-1.json"))
            old_pool = yk_proxy.POOL
            yk_proxy.POOL = self.make_pool(account)
            try:
                with mock.patch.object(yk_accounts, "fetch_account_profile",
                                       return_value=("uid-1", "Fresh")):
                    handler = self.make_handler()
                    handler._route_accounts_sync_profile({"uid": "uid-1"})
            finally:
                yk_proxy.POOL = old_pool
            code, obj = handler.captured
            self.assertEqual(code, 200)
            self.assertEqual(obj["updated"][0]["nickname"], "Fresh")
            self.assertEqual(obj["failed"], [])

    def test_route_reports_failures_without_failing_the_batch(self):
        with tempfile.TemporaryDirectory() as directory:
            account = yk_accounts.Account(
                {"uid": "uid-1", "accessToken": "tok", "realm": "cn"},
                os.path.join(directory, "uid-1.json"))
            old_pool = yk_proxy.POOL
            yk_proxy.POOL = self.make_pool(account)
            try:
                with mock.patch.object(yk_accounts, "fetch_account_profile",
                                       side_effect=RuntimeError("boom")):
                    handler = self.make_handler()
                    handler._route_accounts_sync_profile({"uid": "uid-1"})
            finally:
                yk_proxy.POOL = old_pool
            code, obj = handler.captured
            self.assertEqual(code, 200)
            self.assertEqual(obj["updated"], [])
            self.assertEqual(obj["failed"][0]["uid"], "uid-1")

    def test_route_does_not_report_empty_nickname_as_success(self):
        with tempfile.TemporaryDirectory() as directory:
            account = yk_accounts.Account(
                {"uid": "uid-1", "accessToken": "tok", "realm": "cn"},
                os.path.join(directory, "uid-1.json"))
            old_pool = yk_proxy.POOL
            yk_proxy.POOL = self.make_pool(account)
            try:
                with mock.patch.object(yk_accounts, "fetch_account_profile",
                                       return_value=("uid-1", "")):
                    with mock.patch.object(yk_proxy, "log") as logged:
                        handler = self.make_handler()
                        handler._route_accounts_sync_profile({"uid": "uid-1"})
            finally:
                yk_proxy.POOL = old_pool
            code, obj = handler.captured
            self.assertEqual(code, 200)
            self.assertEqual(obj["updated"], [])
            self.assertEqual(obj["failed"][0]["uid"], "uid-1")
            self.assertIn("no nickname", obj["failed"][0]["error"])
            messages = [str(call.args[0]) for call in logged.call_args_list
                        if call.args]
            self.assertFalse([m for m in messages
                              if "nickname synced" in m], messages)


if __name__ == "__main__":
    unittest.main()
