"""Persistent local generation queue tests. Run with: python tests/generation_queue.test.py"""
from __future__ import annotations

import base64
import json
import os
import re
import sys
import tempfile
import threading
import time
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent.parent / "prototype-v1"))
# Importing the service recovers interrupted jobs. Keep tests away from real jobs.
_state = tempfile.TemporaryDirectory(prefix="aiphoto-queue-test-")
unittest.addModuleCleanup(_state.cleanup)
with patch.dict(os.environ, {"AIPHOTO_GENERATION_STATE_DIR": _state.name}):
    import auth_service
unittest.addModuleCleanup(auth_service.GENERATION_TASKS.shutdown)

PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")


class MockProvider(BaseHTTPRequestHandler):
    mode = "success"
    polls = 0
    posts: list[dict] = []

    def log_message(self, *args):
        pass

    def send_body(self, obj, status=200, content_type="application/json"):
        raw = obj if isinstance(obj, bytes) else json.dumps(obj).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        data = json.loads(self.rfile.read(length))
        type(self).posts.append({"authorization": self.headers.get("Authorization"), "body": data})
        self.send_body({"id": "provider-task-1", "status": "running"})

    def do_GET(self):
        if self.path.startswith("/v1/api/result"):
            type(self).polls += 1
            if type(self).mode == "failed":
                self.send_body({"id": "provider-task-1", "status": "failed", "error": "generate failed"})
            elif type(self).polls < 3:
                self.send_body({"id": "provider-task-1", "status": "running"})
            else:
                self.send_body({"id": "provider-task-1", "status": "succeeded",
                                "results": [{"url": f"http://127.0.0.1:{self.server.server_port}/result.png"}]})
        elif self.path == "/result.png":
            self.send_body(PNG, content_type="image/png")
        else:
            self.send_body({"error": "missing"}, status=404)


class GenerationQueueTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mock = ThreadingHTTPServer(("127.0.0.1", 0), MockProvider)
        cls.mock_url = f"http://127.0.0.1:{cls.mock.server_port}"
        threading.Thread(target=cls.mock.serve_forever, daemon=True).start()

    @classmethod
    def tearDownClass(cls):
        cls.mock.shutdown()
        cls.mock.server_close()

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        MockProvider.mode = "success"
        MockProvider.polls = 0
        MockProvider.posts = []
        self.manager = auth_service.GenerationTaskManager(Path(self.temp.name), poll_interval=0.04, poll_timeout=3)
        self.addCleanup(self.manager.shutdown)
        self.manager.GENERATE_URL = re.compile(r"http://127\.0\.0\.1:\d+/v1/api/generate\Z")

    def payload(self, task_id="bg-unit-test-0001"):
        return {"id": task_id, "imageUrl": self.mock_url + "/v1/api/generate", "imageKey": "secret-test-key",
                "model": "nano-banana-3", "prompt": "测试", "aspectRatio": "auto", "imageSize": "4K",
                "images": ["data:image/png;base64," + base64.b64encode(PNG).decode()]}

    def wait(self, task_id, wanted=("succeeded", "failed"), timeout=5):
        end = time.time() + timeout
        while time.time() < end:
            result = self.manager.status(task_id)
            if result["status"] in wanted:
                return result
            time.sleep(0.03)
        self.fail("task did not finish: " + json.dumps(self.manager.status(task_id), ensure_ascii=False))

    def test_worker_finishes_without_page_and_persists_result_not_key(self):
        submitted = self.manager.submit(self.payload())
        self.assertIn(submitted["status"], {"submitted", "running"})
        result = self.wait("bg-unit-test-0001")
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["providerTaskId"], "provider-task-1")
        self.assertTrue(result["results"][0]["url"].startswith("data:image/png;base64,"))
        self.assertEqual(MockProvider.posts[0]["authorization"], "Bearer secret-test-key")
        self.assertEqual(MockProvider.posts[0]["body"]["replyType"], "async")
        self.assertEqual(MockProvider.posts[0]["body"]["imageSize"], "4K")
        stored = (Path(self.temp.name) / "task-bg-unit-test-0001.json").read_text("utf-8")
        self.assertNotIn("secret-test-key", stored)
        self.assertNotIn("data:image", stored)
        reopened = auth_service.GenerationTaskManager(Path(self.temp.name), poll_interval=0.04, poll_timeout=3)
        try:
            self.assertEqual(reopened.status("bg-unit-test-0001")["results"][0]["url"], result["results"][0]["url"])
        finally:
            reopened.shutdown()

    def test_submit_is_idempotent_and_failed_provider_is_terminal(self):
        MockProvider.mode = "failed"
        self.manager.submit(self.payload("bg-unit-test-0002"))
        again = self.manager.submit(self.payload("bg-unit-test-0002"))
        self.assertEqual(again["id"], "bg-unit-test-0002")
        result = self.wait("bg-unit-test-0002")
        self.assertEqual(result["status"], "failed")
        self.assertIn("generate failed", result["error"])
        self.assertEqual(len(MockProvider.posts), 1)

    def test_results_are_stored_per_task_without_overwriting_other_tasks(self):
        first, second = "bg-unit-test-iso1", "bg-unit-test-iso2"
        self.manager.submit(self.payload(first))
        self.wait(first)
        self.manager.submit(self.payload(second))
        self.wait(second)
        first_result = self.manager.status(first)
        second_result = self.manager.status(second)
        files1 = [entry["filename"] for entry in first_result["resultFiles"]]
        files2 = [entry["filename"] for entry in second_result["resultFiles"]]
        self.assertTrue(files1 and all(name.startswith("result-" + first + "-") for name in files1))
        self.assertTrue(files2 and all(name.startswith("result-" + second + "-") for name in files2))
        self.assertNotEqual(files1, files2)
        for name in files1 + files2:
            self.assertTrue((Path(self.temp.name) / name).is_file(), name)
        reopened = auth_service.GenerationTaskManager(Path(self.temp.name), poll_interval=0.04, poll_timeout=3)
        try:
            self.assertEqual(reopened.status(first)["status"], "succeeded")
            self.assertEqual(reopened.status(second)["status"], "succeeded")
        finally:
            reopened.shutdown()

    def test_legacy_shared_result_file_is_not_served_as_task_result(self):
        task_id = "bg-unit-test-legacy"
        (Path(self.temp.name) / "result-0.png").write_bytes(PNG)
        task = {"id": task_id, "status": "succeeded", "error": "", "providerTaskId": "provider-old",
                "providerStatus": "succeeded", "model": "nano-banana-3", "origin": self.mock_url,
                "createdAt": time.time(), "updatedAt": time.time(),
                "resultFiles": [{"filename": "result-0.png", "mime": "image/png"}]}
        (Path(self.temp.name) / ("task-" + task_id + ".json")).write_text(json.dumps(task), "utf-8")
        reopened = auth_service.GenerationTaskManager(Path(self.temp.name), poll_interval=0.04, poll_timeout=3)
        try:
            result = reopened.status(task_id)
            self.assertEqual(result["status"], "unconfirmed")
            self.assertEqual(result["resultFiles"], [])
            self.assertNotIn("results", result)
            self.assertIn("覆盖", result["error"])
        finally:
            reopened.shutdown()

    def test_restart_marks_running_task_interrupted_without_losing_id(self):
        task_id = "bg-unit-test-0003"
        task = {"id": task_id, "status": "running", "error": "", "providerTaskId": "provider-old",
                "providerStatus": "running", "model": "nano-banana-3", "origin": self.mock_url,
                "createdAt": time.time(), "updatedAt": time.time(), "resultFiles": []}
        (Path(self.temp.name) / ("task-" + task_id + ".json")).write_text(json.dumps(task), "utf-8")
        reopened = auth_service.GenerationTaskManager(Path(self.temp.name), poll_interval=0.04, poll_timeout=3)
        try:
            result = reopened.status(task_id)
            self.assertEqual(result["status"], "interrupted")
            self.assertEqual(result["providerTaskId"], "provider-old")
            self.assertEqual(result["id"], task_id)
            self.assertIn("重启", result["error"])
        finally:
            reopened.shutdown()

    def test_http_routes_delegate_to_persistent_manager(self):
        server = ThreadingHTTPServer(("127.0.0.1", 0), auth_service.Handler)
        previous = auth_service.GENERATION_TASKS
        auth_service.GENERATION_TASKS = self.manager
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(lambda: (auth_service.GenerationTaskManager.shutdown(previous), server.shutdown(), server.server_close()))

        def post(path, body):
            request = urllib.request.Request(
                f"http://127.0.0.1:{server.server_port}{path}", data=json.dumps(body).encode("utf-8"),
                headers={"Content-Type": "application/json", "X-AIPhoto-Client": "aiphoto-prototype-v1"}, method="POST")
            with urllib.request.urlopen(request, timeout=5) as response:
                return json.loads(response.read().decode("utf-8"))

        self.assertTrue(post("/api/generation/capabilities", {})["background"])
        task_id = "bg-unit-test-http"
        self.assertIn(post("/api/generation/submit", self.payload(task_id))["task"]["status"], {"submitted", "running"})
        result = self.wait(task_id)
        status = post("/api/generation/status", {"id": task_id})["task"]
        self.assertEqual(status["status"], "succeeded")
        self.assertEqual(status["results"][0]["url"], result["results"][0]["url"])


if __name__ == "__main__":
    unittest.main()
