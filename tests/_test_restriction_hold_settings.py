"""Tests for restriction hold protection settings, runtime hold state, and instant reset.

Pins the contract for operator-configurable pause duration and manual unfreeze
when upstream triggers 403 / code 11140 restriction waves.

    python -m unittest tests/_test_restriction_hold_settings.py
"""
import os
import sys
import tempfile
import time
import unittest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import yk_settings
import yk_proxy


class RestrictionHoldSettingsTests(unittest.TestCase):
    def setUp(self):
        self.base_dir = os.path.dirname(os.path.abspath(__file__))
        self.temp_dir = tempfile.mkdtemp(dir=self.base_dir)
        yk_proxy.reset_restriction_state()

    def tearDown(self):
        yk_proxy.reset_restriction_state()
        import shutil
        shutil.rmtree(self.temp_dir, ignore_errors=True)

    def test_default_and_env_fallback(self):
        # Default is 1800.0 seconds
        self.assertEqual(yk_settings.restriction_hold_seconds(self.temp_dir), 1800.0)

        # Environment variable override
        old_env = os.environ.get("YK_RESTRICTION_HOLD_SECONDS")
        try:
            os.environ["YK_RESTRICTION_HOLD_SECONDS"] = "300"
            self.assertEqual(yk_settings.restriction_hold_seconds(self.temp_dir), 300.0)
        finally:
            if old_env is None:
                os.environ.pop("YK_RESTRICTION_HOLD_SECONDS", None)
            else:
                os.environ["YK_RESTRICTION_HOLD_SECONDS"] = old_env

    def test_set_restriction_hold_validation(self):
        # Valid positive seconds
        saved = yk_settings.set_restriction_hold_seconds(self.temp_dir, 600)
        self.assertEqual(saved, 600)
        self.assertEqual(yk_settings.restriction_hold_seconds(self.temp_dir), 600.0)

        # Valid 0 to disable
        saved0 = yk_settings.set_restriction_hold_seconds(self.temp_dir, 0)
        self.assertEqual(saved0, 0)
        self.assertEqual(yk_settings.restriction_hold_seconds(self.temp_dir), 0.0)

        # Negative number raises ValueError
        with self.assertRaises(ValueError):
            yk_settings.set_restriction_hold_seconds(self.temp_dir, -1)

        # Boolean raises ValueError
        with self.assertRaises(ValueError):
            yk_settings.set_restriction_hold_seconds(self.temp_dir, True)

        # Exceeds max raises ValueError
        with self.assertRaises(ValueError):
            yk_settings.set_restriction_hold_seconds(self.temp_dir, 86400 * 30)

    def test_runtime_holds_and_instant_reset(self):
        now = 10000.0
        # Manually seed a restriction hold on 'international'
        with yk_proxy._RESTRICTION_LOCK:
            yk_proxy._RESTRICTION_HOLD["international"] = now + 500.0
            yk_proxy._RESTRICTION_HOLD["domestic"] = now + 200.0

        holds = yk_proxy.all_restriction_holds(now=now)
        self.assertEqual(holds.get("international"), 500)
        self.assertEqual(holds.get("domestic"), 200)
        self.assertAlmostEqual(yk_proxy.restriction_hold_remaining("international", now=now), 500.0)

        # Test clamp_restriction_holds
        yk_proxy.clamp_restriction_holds(100.0, now=now)
        holds_clamped = yk_proxy.all_restriction_holds(now=now)
        self.assertEqual(holds_clamped.get("international"), 100)
        self.assertEqual(holds_clamped.get("domestic"), 100)

        # Test reset specific realm
        yk_proxy.reset_restriction_state(realm="domestic")
        holds_after_domestic = yk_proxy.all_restriction_holds(now=now)
        self.assertNotIn("domestic", holds_after_domestic)
        self.assertIn("international", holds_after_domestic)

        # Test full reset
        yk_proxy.reset_restriction_state()
        self.assertEqual(yk_proxy.all_restriction_holds(now=now), {})
        self.assertEqual(yk_proxy.restriction_hold_remaining("international", now=now), 0.0)

    def test_disabled_hold_prevents_wave_pause(self):
        now = 20000.0
        # Configure 0 seconds (disabled)
        old_accounts_dir = yk_proxy.ACCOUNTS_DIR
        yk_proxy.ACCOUNTS_DIR = self.temp_dir
        try:
            yk_settings.set_restriction_hold_seconds(self.temp_dir, 0)
            # Trigger restrictions for distinct accounts
            res1 = yk_proxy.note_account_restriction("international", uid="u1", now=now)
            res2 = yk_proxy.note_account_restriction("international", uid="u2", now=now + 1)
            res3 = yk_proxy.note_account_restriction("international", uid="u3", now=now + 2)
            self.assertEqual(res1, 0.0)
            self.assertEqual(res2, 0.0)
            self.assertEqual(res3, 0.0)
            self.assertEqual(yk_proxy.restriction_hold_remaining("international", now=now + 2), 0.0)
        finally:
            yk_proxy.ACCOUNTS_DIR = old_accounts_dir

    def test_bodyless_posts_and_settings_view(self):
        self.assertIn("/settings/restriction/reset", yk_proxy.BODYLESS_PANEL_POSTS)
        view = yk_proxy.runtime_settings_view()
        self.assertIn("restriction_hold_seconds", view)
        self.assertIn("restriction_holds", view)


if __name__ == "__main__":
    unittest.main()
