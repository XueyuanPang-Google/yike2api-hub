"""限速相关的本地准入：按 Key 的并发槽 + 请求体大小上限。

希沃上游只接受 stream=true，所以「限速」在这一层分两条：

  * 客户端维度：同一个 API Key 的并发请求数上限（`_acquire_key_slot`），
    超过直接在网关回 429，不消耗上游额度；
  * 请求维度：超大 body 在读之前就被拒（`_test_http_limits.py` 覆盖）。

这个套件钉住第一条：计数、隔离、释放、无限制时的直通。纯内存，不联网。

    python tests/_test_yike_rate.py
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import yk_proxy as P


class KeyConcurrencyTests(unittest.TestCase):
    def setUp(self):
        # 每个用例用独立 key id，避免互相污染。
        self.key = {"id": "test-key-%s" % id(self), "concurrency_limit": 2}

    def tearDown(self):
        P._release_key_slot(self.key)
        P._release_key_slot(self.key)

    def test_allows_up_to_limit(self):
        ok, current, limit = P._acquire_key_slot(self.key)
        self.assertTrue(ok)
        self.assertEqual((current, limit), (1, 2))
        ok, current, _ = P._acquire_key_slot(self.key)
        self.assertTrue(ok)
        self.assertEqual(current, 2)

    def test_rejects_over_limit(self):
        P._acquire_key_slot(self.key)
        P._acquire_key_slot(self.key)
        ok, current, limit = P._acquire_key_slot(self.key)
        self.assertFalse(ok)
        self.assertEqual((current, limit), (2, 2))

    def test_release_frees_a_slot(self):
        P._acquire_key_slot(self.key)
        P._acquire_key_slot(self.key)
        self.assertFalse(P._acquire_key_slot(self.key)[0])
        P._release_key_slot(self.key)
        self.assertTrue(P._acquire_key_slot(self.key)[0])

    def test_other_keys_are_isolated(self):
        other = {"id": "other-key-%s" % id(self), "concurrency_limit": 1}
        self.assertTrue(P._acquire_key_slot(self.key)[0])
        self.assertTrue(P._acquire_key_slot(self.key)[0])
        self.assertFalse(P._acquire_key_slot(self.key)[0])
        # 另一个 key 有自己的槽。
        self.assertTrue(P._acquire_key_slot(other)[0])
        P._release_key_slot(other)

    def test_unlimited_key_passes_through(self):
        unlimited = {"id": "unlimited-%s" % id(self), "concurrency_limit": 0}
        for _ in range(50):
            self.assertTrue(P._acquire_key_slot(unlimited)[0])

    def test_missing_key_is_unrestricted(self):
        for entry in (None, {}, {"id": ""}):
            self.assertTrue(P._acquire_key_slot(entry)[0])


if __name__ == "__main__":
    unittest.main()
