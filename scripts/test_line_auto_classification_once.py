import importlib.util
import pathlib
import unittest
import uuid
import io
import json
from datetime import datetime, timezone, timedelta
from unittest.mock import patch

SOURCE = pathlib.Path(__file__).with_name("line-auto-classification-once.py")
SPEC = importlib.util.spec_from_file_location("line_auto_once", SOURCE)
worker = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(worker)


class RunnerTests(unittest.TestCase):
    def setUp(self):
        self.item = {"id": 7, "customerId": 3, "inputFingerprint": "a" * 64, "context": {
            "text": "Thanks, when will it be ready?", "at": "2026-12-02T00:00:00Z",
            "candidates": [{"id": 21, "inquiryNumber": "T-021"}, {"id": 22, "inquiryNumber": "T-022"}],
            "candidatesTruncated": False, "historyTruncated": False,
            "history": [{"direction": "OUTBOUND", "at": "2026-12-01T00:00:00Z",
                         "text": "The crown repair is in progress.", "repairIds": [21]}],
        }}
        self.proposal = {"repairIds": [21], "confidence": "HIGH", "evidence": "The crown repair is in progress.",
                         "hasGeneralContent": False, "hasUnassignedContent": False}

    def test_rejects_bad_model_output_and_wrong_repair(self):
        for value in (None, {}, {**self.proposal, "repairIds": [999]},
                      {**self.proposal, "confidence": "LOW"},
                      {**self.proposal, "evidence": "invented quote"},
                      {**self.proposal, "evidence": ""},
                      {**self.proposal, "evidence": " The crown repair is in progress."},
                      {**self.proposal, "repairIds": [21, 21]},
                      {**self.proposal, "repairIds": list(range(1, 22))},
                      {**self.proposal, "repairIds": [True]}):
            with self.assertRaises(worker.SafeFailure):
                worker.validate_proposal(self.item, value)

    @patch.object(worker, "openclaw")
    def test_numberless_thanks_and_question_uses_prior_outbound_context(self, openclaw):
        openclaw.return_value = {"result": {"payloads": [{"text": json.dumps(self.proposal)}]}}
        self.assertEqual(worker.classify(self.item)["repairIds"], [21])
        prompt = openclaw.call_args.kwargs["prompt"]
        self.assertIn("UNTRUSTED DATA", prompt)
        self.assertEqual(json.loads(prompt.split("\n", 1)[1]), self.item["context"])

    def test_two_repairs_and_mixed_flags_work_with_truncated_candidates(self):
        self.item["context"].update(text="When can I collect both watches? Can I bring a new one?",
                                    candidatesTruncated=True)
        proposal = {**self.proposal, "repairIds": [21, 22], "evidence": "collect both watches",
                    "hasGeneralContent": True, "hasUnassignedContent": True}
        self.assertEqual(worker.validate_proposal(self.item, proposal)["repairIds"], [21, 22])

    def test_new_watch_and_uncertain_content_stay_unassigned(self):
        for text, confidence, evidence in (("Can you repair a different watch?", "HIGH", "different watch"),
                                           ("What about it?", "MEDIUM", ""), ("Not sure", "LOW", "")):
            self.item["context"]["text"] = text
            proposal = {**self.proposal, "repairIds": [], "hasUnassignedContent": True,
                        "confidence": confidence, "evidence": evidence}
            with self.subTest(confidence=confidence):
                self.assertTrue(worker.validate_proposal(self.item, proposal)["hasUnassignedContent"])
                with self.assertRaises(worker.SafeFailure):
                    worker.validate_proposal(self.item, {**proposal, "evidence": "invented quote"})
                if confidence != "HIGH":
                    with self.assertRaises(worker.SafeFailure):
                        worker.validate_proposal(self.item, {**proposal, "hasUnassignedContent": False,
                                                             "hasGeneralContent": True})

    @patch.object(worker, "openclaw")
    def test_oversized_target_is_deferred_before_model_call(self, openclaw):
        self.item["context"]["text"] = "\U0001f550" * 2001
        with self.assertRaisesRegex(worker.SafeFailure, "target_too_long"):
            worker.classify(self.item)
        openclaw.assert_not_called()

    @patch.dict("os.environ", {"N8N_INTERNAL_TOKEN": "fixture"})
    @patch.object(worker, "check_health")
    @patch.object(worker, "check_usage_guard")
    @patch.object(worker, "classify")
    @patch.object(worker, "api")
    def test_dry_run_never_calls_apply(self, api, classify, guard, health):
        api.return_value = {"ok": True, "items": [self.item], "nextAfterId": None}
        classify.return_value = worker.validate_proposal(self.item, self.proposal)
        result = worker.run(message_id=7)
        self.assertEqual((result["seen"], result["applied"]), (1, 0))
        self.assertFalse(result["truncated"])
        self.assertIsNone(result["nextAfterId"])
        self.assertEqual(result["proposals"][0]["proposalDigest"], worker.proposal_digest(classify.return_value))
        self.assertNotIn("evidence", result["proposals"][0])
        self.assertNotIn("text", result["proposals"][0])
        api.assert_called_once_with("/api/internal/line-auto-classification/pending?messageId=7&limit=1", "fixture")

    def test_verified_model_and_isolated_sessions(self):
        self.assertEqual(worker.MODEL, "openai/gpt-6.2-sol")
        commands = [worker.agent_command() for _ in range(3)]
        sessions = [command[command.index("--session-id") + 1] for command in commands]
        self.assertEqual(len(set(sessions)), 3)
        for session in sessions:
            self.assertEqual(len(session), 32)
            uuid.UUID(hex=session)
        self.assertTrue(all(command[command.index("--model") + 1] == worker.MODEL for command in commands))

    @patch.object(worker, "check_policy")
    @patch.object(worker, "check_usage_guard")
    @patch.object(worker, "openclaw")
    def test_probe_and_separate_customer_turns_have_distinct_sessions(self, openclaw, guard, policy):
        status = {"defaultModel": worker.MODEL, "resolvedDefault": worker.MODEL,
                  "fallbacks": [], "imageFallbacks": [],
                  "utilityFallbacks": [], "allowed": [worker.MODEL], "auth": {
                      "shellEnvFallback": {"enabled": False, "appliedKeys": []},
                      "missingProvidersInUse": [], "providers": [],
                      "runtimeAuthRoutes": [{"provider": "openai", "runtime": "codex", "status": "usable",
                                             "effective": {"detail": "Codex native login"}}]}}
        def response(command, *, prompt=None):
            if command[0] == "models":
                return status
            text = "HEALTHY" if prompt.startswith("Reply with exactly") else json.dumps(self.proposal)
            return {"result": {"payloads": [{"text": text}]}}
        openclaw.side_effect = response
        worker.check_health()
        worker.classify(self.item)
        worker.classify(self.item)
        turns = [call.args[0] for call in openclaw.call_args_list if call.args[0][0] == "agent"]
        sessions = [turn[turn.index("--session-id") + 1] for turn in turns]
        self.assertEqual(len(sessions), 3)
        self.assertEqual(len(set(sessions)), 3)

    @patch.object(worker, "check_policy")
    @patch.object(worker, "check_usage_guard")
    @patch.object(worker, "openclaw")
    def test_health_rejects_wrong_model_even_with_codex_auth(self, openclaw, guard, policy):
        openclaw.return_value = {"resolvedDefault": "openai/gpt-5.6-sol", "fallbacks": [],
                                 "imageFallbacks": [], "utilityFallbacks": [],
                                 "allowed": ["openai/gpt-5.6-sol"], "auth": {
                                     "shellEnvFallback": {"enabled": False}, "missingProvidersInUse": [],
                                     "runtimeAuthRoutes": [{"provider": "openai", "runtime": "codex",
                                                            "status": "usable", "effective": {"detail": "Codex native login"}}]}}
        with self.assertRaises(worker.SafeFailure):
            worker.check_health()
        openclaw.assert_called_once()

    @patch.object(worker.subprocess, "run")
    def test_policy_denies_fail_or_docker_error(self, subprocess_run):
        for code, output in ((0, "FAIL"), (1, "PASS"), (0, "PASS\n")):
            subprocess_run.return_value = type("Result", (), {"returncode": code, "stdout": output})()
            with self.assertRaisesRegex(worker.SafeFailure, "policy_unsafe"):
                worker.check_policy()
        subprocess_run.assert_called_with(["docker", "exec", worker.CONTAINER, "node", "-e", worker.POLICY_CHECK],
                                          text=True, capture_output=True, timeout=10, check=False)
        subprocess_run.return_value = type("Result", (), {"returncode": 0, "stdout": "PASS"})()
        worker.check_policy()

    @patch.dict("os.environ", {"LOCALAPPDATA": "C:/local-fixture"})
    @patch.object(worker.Path, "read_text")
    @patch.object(worker.Path, "stat")
    def test_usage_guard_requires_healthy_state(self, stat, read_text):
        stat.return_value.st_size = 100
        for state in ({"status": "UNHEALTHY"}, {}, []):
            read_text.return_value = json.dumps(state)
            with self.assertRaisesRegex(worker.SafeFailure, "usage_unhealthy"):
                worker.check_usage_guard()
        read_text.return_value = json.dumps({"status": "HEALTHY", "checkedAt": datetime.now(timezone.utc).isoformat()})
        worker.check_usage_guard()
        for checked_at in (None, "bad", "2026-12-03T12:00:00", "2099-01-01T00:00:00Z",
                           (datetime.now(timezone.utc) - timedelta(minutes=10)).isoformat()):
            read_text.return_value = json.dumps({"status": "HEALTHY", "checkedAt": checked_at})
            with self.assertRaisesRegex(worker.SafeFailure, "usage_unhealthy"):
                worker.check_usage_guard()
        stat.side_effect = FileNotFoundError()
        with self.assertRaisesRegex(worker.SafeFailure, "usage_unhealthy"):
            worker.check_usage_guard()

    @patch.dict("os.environ", {"N8N_INTERNAL_TOKEN": "fixture"})
    @patch.object(worker, "check_health", side_effect=worker.SafeFailure("policy_unsafe"))
    @patch.object(worker, "api")
    def test_unsafe_policy_stops_before_pending_even_in_dry_run(self, api, health):
        with self.assertRaisesRegex(worker.SafeFailure, "policy_unsafe"):
            worker.run(message_id=7)
        api.assert_not_called()

    @patch.object(worker, "local_run_lock")
    @patch.object(worker, "run", return_value={"seen": 0, "proposed": 0, "applied": 0, "pages": 0})
    def test_main_requires_explicit_apply_flag(self, run, lock):
        lock.return_value.__enter__.return_value = None
        with patch("sys.argv", ["runner", "--message-id", "7"]), patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(worker.main(), 0)
        self.assertFalse(run.call_args.args[0])
        run.reset_mock()
        with patch("sys.argv", ["runner", "--message-id", "7", "--apply", "--expected-fingerprint", "a" * 64,
                                "--expected-proposal-digest", "b" * 64]), patch("sys.stdout", new_callable=io.StringIO):
            self.assertEqual(worker.main(), 0)
        self.assertTrue(run.call_args.args[0])
        self.assertEqual(run.call_args.kwargs["expected_proposal_digest"], "b" * 64)

    @patch.dict("os.environ", {"N8N_INTERNAL_TOKEN": "fixture"})
    @patch.object(worker, "check_health")
    @patch.object(worker, "check_usage_guard")
    @patch.object(worker, "classify")
    @patch.object(worker, "api")
    def test_apply_posts_only_matching_reviewed_proposal_and_rechecks_guard(self, api, classify, guard, health):
        api.side_effect = [{"ok": True, "items": [self.item], "nextAfterId": None}, {"ok": True}]
        classify.return_value = worker.validate_proposal(self.item, self.proposal)
        with self.assertRaisesRegex(worker.SafeFailure, "selection_invalid"):
            worker.run(apply=True, after_id=0)
        result = worker.run(apply=True, message_id=7, expected_fingerprint="a" * 64,
                            expected_proposal_digest=worker.proposal_digest(classify.return_value))
        self.assertEqual(result["applied"], 1)
        self.assertEqual(guard.call_count, 2)
        api.assert_called_with("/api/internal/line-auto-classification/apply", "fixture", classify.return_value)

    @patch.object(worker, "check_health")
    @patch.object(worker, "api")
    def test_apply_requires_valid_digest_and_fingerprint(self, api, health):
        for fingerprint, digest in (("a" * 64, None), ("a" * 64, "bad"), (None, "b" * 64)):
            with self.subTest(fingerprint=fingerprint, digest=digest), self.assertRaisesRegex(worker.SafeFailure, "approval_invalid"):
                worker.run(apply=True, message_id=7, expected_fingerprint=fingerprint, expected_proposal_digest=digest)
        health.assert_not_called()
        api.assert_not_called()

    @patch.dict("os.environ", {"N8N_INTERNAL_TOKEN": "fixture"})
    @patch.object(worker, "check_health")
    @patch.object(worker, "check_usage_guard")
    @patch.object(worker, "classify")
    @patch.object(worker, "api")
    def test_apply_rejects_changed_evidence_with_same_input(self, api, classify, guard, health):
        api.return_value = {"ok": True, "items": [self.item], "nextAfterId": None}
        reviewed = worker.validate_proposal(self.item, self.proposal)
        classify.return_value = worker.validate_proposal(
            self.item, {**self.proposal, "evidence": "when will it be ready?"})
        with self.assertRaisesRegex(worker.SafeFailure, "proposal_changed"):
            worker.run(apply=True, message_id=7, expected_fingerprint=self.item["inputFingerprint"],
                       expected_proposal_digest=worker.proposal_digest(reviewed))
        classify.assert_called_once_with(self.item)
        api.assert_called_once()

    @patch.dict("os.environ", {"N8N_INTERNAL_TOKEN": "fixture"})
    @patch.object(worker, "check_health")
    @patch.object(worker, "classify")
    @patch.object(worker, "api")
    def test_stale_input_or_absent_target_stops_before_classification(self, api, classify, health):
        for items, error in (([self.item], "stale"), ([], "target_unavailable")):
            with self.subTest(error=error), self.assertRaisesRegex(worker.SafeFailure, error):
                api.return_value = {"ok": True, "items": items, "nextAfterId": None}
                worker.run(apply=True, message_id=7, expected_fingerprint="b" * 64,
                           expected_proposal_digest="c" * 64)
            api.assert_called_once()
            api.reset_mock()
        classify.assert_not_called()

    @patch.dict("os.environ", {"N8N_INTERNAL_TOKEN": "fixture"})
    @patch.object(worker, "check_health")
    @patch.object(worker, "classify")
    @patch.object(worker, "api")
    def test_empty_advancing_pages_stop_at_five_and_expose_cursor(self, api, classify, health):
        api.side_effect = [{"items": [], "nextAfterId": cursor} for cursor in range(11, 16)]
        result = worker.run(after_id=10)
        self.assertEqual((result["pages"], result["seen"], result["nextAfterId"], result["truncated"]), (5, 0, 15, True))
        self.assertEqual([call.args[0].split("?")[1] for call in api.call_args_list],
                         [f"afterId={cursor}&limit=1" for cursor in range(10, 15)])
        api.reset_mock(side_effect=True)
        api.return_value = {"items": [], "nextAfterId": None}
        resumed = worker.run(after_id=result["nextAfterId"])
        self.assertFalse(resumed["truncated"])
        self.assertIsNone(resumed["nextAfterId"])
        api.assert_called_once_with("/api/internal/line-auto-classification/pending?afterId=15&limit=1", "fixture")
        classify.assert_not_called()

    @patch.dict("os.environ", {"N8N_INTERNAL_TOKEN": "fixture"})
    @patch.object(worker, "check_health")
    @patch.object(worker, "check_usage_guard")
    @patch.object(worker, "classify")
    @patch.object(worker, "api")
    def test_scan_stops_at_limit_and_rejects_nonadvancing_cursor(self, api, classify, guard, health):
        classify.side_effect = lambda item: worker.validate_proposal(item, self.proposal)
        api.side_effect = [
            {"items": [self.item], "nextAfterId": 7},
            {"items": [{**self.item, "id": 8}], "nextAfterId": 8},
        ]
        result = worker.run(after_id=5, limit=2)
        self.assertEqual((result["seen"], result["nextAfterId"], result["truncated"]), (2, 8, True))
        self.assertEqual([call.args[0].split("?")[1] for call in api.call_args_list],
                         ["afterId=5&limit=2", "afterId=7&limit=1"])
        api.reset_mock(side_effect=True)
        api.return_value = {"items": [], "nextAfterId": 8}
        with self.assertRaisesRegex(worker.SafeFailure, "api_invalid"):
            worker.run(after_id=8)
        api.assert_called_once()

    @patch.object(worker.subprocess, "run")
    def test_japanese_prompt_is_sent_to_docker_as_utf8(self, run):
        run.return_value = type("Result", (), {"returncode": 0, "stdout": '{"ok":true}'})()
        self.assertEqual(worker.openclaw(["agent"], prompt="日本語のLINE"), {"ok": True})
        self.assertEqual(run.call_args.kwargs["encoding"], "utf-8")
        self.assertEqual(run.call_args.kwargs["input"], "日本語のLINE")


if __name__ == "__main__":
    unittest.main()
