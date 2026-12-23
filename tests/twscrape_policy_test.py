import asyncio
import gzip
import io
import json
import runpy
import sqlite3
import sys
import time
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import httpx
import twscrape
from twscrape import http as tws_http


worker = Path(__file__).resolve().parent.parent / "apps/service/python/twscrape_worker.py"
scope = runpy.run_path(str(worker))
HOUR, DAY = scope["HOUR"], scope["DAY"]


class PolicyTest(unittest.TestCase):
    def setUp(self):
        self.temp = TemporaryDirectory(dir=sys.argv[1])
        self.addCleanup(self.temp.cleanup)
        self.db = str(Path(self.temp.name) / 'test.sqlite')
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("CREATE TABLE settings(key TEXT PRIMARY KEY,value_json TEXT NOT NULL)")

    def test_rolling_caps_across_connections(self):
        reserve = scope["reserve_request"]
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("INSERT INTO settings VALUES (?,?)", (scope["REQUEST_KEY"], json.dumps(list(range(59)))))
        self.assertIsNone(reserve(self.db, 59))
        self.assertEqual(reserve(self.db, 60), HOUR)
        with closing(sqlite3.connect(self.db)) as db, db:
            stamps = [hour * HOUR + attempt for hour in range(10) for attempt in range(60)]
            db.execute("UPDATE settings SET value_json=? WHERE key=?", (json.dumps(stamps), scope["REQUEST_KEY"]))
        self.assertEqual(reserve(self.db, 14 * HOUR), DAY)
        self.assertIsNone(reserve(self.db, DAY))

    def test_shared_transport_serializes_and_limits_search_pages(self):
        calls = []
        active = 0

        async def upstream(_self, request):
            nonlocal active
            self.assertEqual(active, 0)
            active += 1
            try:
                calls.append(str(request.url))
                if request.url.host == "abs.twimg.com":
                    self.assertNotIn("cookie", request.headers)
                    self.assertNotIn("authorization", request.headers)
                await asyncio.sleep(.001)
                return httpx.Response(200, json={"data": {"fixture": True}})
            finally:
                active -= 1

        class Post:
            def __init__(self, number):
                self.id_str = str(number)

            def json(self):
                return json.dumps({"id_str": self.id_str, "rawContent": "sqlite"})

        async def search(_api, _query, limit):
            self.assertEqual(limit, 40)
            async with tws_http.make_client(backend="httpx", headers={"authorization": "fixture"}) as client:
                await asyncio.gather(*(client.get(f"https://abs.twimg.com/fixture-{i}.js") for i in range(2)))
                for page in range(3):
                    await client.get(f"https://x.com/i/api/graphql/fixture/SearchTimeline?cursor={page}")
                    for index in range(20):
                        yield Post(page * 20 + index + 1)

        request = self.request("search", query="sqlite")
        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream), patch.object(twscrape.API, "search", search):
            reply = asyncio.run(scope["live_request"](request))
        self.assertEqual(reply["status"], 200)
        self.assertEqual([p["id"] for p in reply["items"]], [str(i) for i in range(1, 41)])
        self.assertEqual(len(calls), 4)
        with closing(sqlite3.connect(self.db)) as db:
            log = db.execute("SELECT value_json FROM settings WHERE key='twscrape:operations'").fetchone()[0]
            self.assertEqual([kind for _, kind in json.loads(log)], ["support", "support", "search", "search"])
            self.assertNotIn("cursor", log)

    def test_persistent_search_reuses_pool_and_stops_repeated_body(self):
        calls = []

        async def upstream(pool, request):
            calls.append(id(pool))
            return httpx.Response(200, json={"data": {"fixture": True}})

        async def search(_api, _query, limit):
            async with tws_http.make_client(backend="httpx") as client:
                for page in range(2):
                    await client.get(f"https://x.com/i/api/graphql/fixture/SearchTimeline?cursor={page}")
            if False:
                yield None

        async def exercise():
            async with httpx.AsyncHTTPTransport(trust_env=False) as pool:
                for _ in range(2):
                    stats = dict(attempted=0, received=0, raw=0, repeated=0, limited=False)
                    response = await scope["live_request"](self.request("search", query="fixture"), pool, stats)
                    self.assertEqual(response["status"], 200)
                    self.assertTrue(stats["samePage"])
                    self.assertEqual((stats["attempted"], stats["received"]), (2, 2))
                self.assertEqual(calls, [id(pool)] * 4)

        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream), patch.object(twscrape.API, "search", search):
            asyncio.run(exercise())

    def test_discovery_only_with_identical_guarded_transport(self):
        """Same two support files per operation, two search pages and three stale items."""
        async def upstream(_self, _request):
            return httpx.Response(200, json={"data": {}})

        async def issue(operation, count, support=True):
            async with tws_http.make_client(backend="httpx") as client:
                if support:
                    for i in range(2):
                        await client.get(f"https://abs.twimg.com/fixture-{i}.js")
                for i in range(count):
                    await client.get(f"https://x.com/i/api/graphql/fixture/{operation}?page={i}")

        async def following(_api, _identity, limit):
            await issue("following", 1)
            return
            yield

        async def lookup(_api, post_id):
            await issue(str(post_id), 1, post_id == 1)

        async def search(_api, _query, limit):
            await issue("search", 2)
            return
            yield

        def cycle(optional):
            with closing(sqlite3.connect(self.db)) as db:
                def log():
                    row = db.execute("SELECT value_json FROM settings WHERE key='twscrape:operations'").fetchone()
                    return [op for _, op in json.loads(row[0])] if row else []
                before = len(log())
                requests = [self.request("search", query="engineering")]
                if optional:
                    requests.extend([self.request("following", accountId="123"), self.request("lookup", ids=["1", "2", "3"])])
                for data in requests:
                    self.assertEqual(asyncio.run(scope["live_request"](data))["status"], 200)
                return log()[before:]

        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream), \
             patch.object(twscrape.API, "following", following), patch.object(twscrape.API, "search", search), \
             patch.object(twscrape.API, "tweet_details", lookup):
            before, after = cycle(True), cycle(False)
            self.assertEqual(before, ["support"] * 2 + ["search"] * 2 + ["support"] * 2 + ["following"]
                             + ["support"] * 2 + ["lookup"] * 3)
            self.assertEqual(after, ["support", "support", "search", "search"])

    def test_optional_work_preserves_two_search_requests_across_accounts(self):
        calls = []
        now = 2 * DAY
        with closing(sqlite3.connect(self.db)) as db, db:
            db.execute("INSERT INTO settings VALUES (?,?)", (scope["REQUEST_KEY"], json.dumps([now - 1000] * 58)))

        async def upstream(_self, request):
            calls.append(request.url.path)
            return httpx.Response(200, json={"data": {}})

        async def following(_api, _identity, limit):
            async with tws_http.make_client(backend="httpx") as client:
                await client.get("https://x.com/i/api/graphql/fixture/Following")
            return
            yield

        async def lookup(_api, _id):
            async with tws_http.make_client(backend="httpx") as client:
                await client.get("https://x.com/i/api/graphql/fixture/Lookup")

        async def search(_api, _query, limit):
            async with tws_http.make_client(backend="httpx") as client:
                for _ in range(2):
                    await client.get("https://x.com/i/api/graphql/fixture/Search")
            return
            yield

        options = self.request("following", accountId="123")
        search_request = self.request("search", query="kernel")
        search_request["credentials"]["handle"] = "other_account"
        with patch("time.time", return_value=now / 1000), \
             patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream), \
             patch.object(twscrape.API, "following", following), patch.object(twscrape.API, "search", search), \
             patch.object(twscrape.API, "tweet_details", lookup):
            self.assertEqual(asyncio.run(scope["live_request"](options))["status"], 204)
            self.assertEqual(asyncio.run(scope["live_request"](self.request("lookup", ids=["123"])))["status"], 204)
            self.assertEqual(asyncio.run(scope["live_request"](search_request))["status"], 200)
        self.assertEqual(calls, ["/i/api/graphql/fixture/Search"] * 2)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(len(json.loads(db.execute("SELECT value_json FROM settings WHERE key=?", (scope["REQUEST_KEY"],)).fetchone()[0])), 60)

    def test_persistent_worker_reuses_initialization_and_stops_at_restriction(self):
        from twscrape.queue_client import XClIdGenStore, XClIdGen
        calls = []

        async def upstream(_self, request):
            calls.append(request.url.path)
            return httpx.Response(403 if len(calls) == 4 else 200, json={"data": {}})

        async def initialize(**_kwargs):
            async with tws_http.make_client(backend="httpx") as client:
                await client.get("https://abs.twimg.com/fixture.js")
            return object()

        async def search(_api, _query, limit):
            await XClIdGenStore.get("offline")
            async with tws_http.make_client(backend="httpx") as client:
                await client.get("https://x.com/i/api/graphql/fixture/Search")
            return
            yield  # An empty async iterator.

        line = json.dumps(self.request("search", query="offline", action="live")) + "\n"
        output = io.StringIO()
        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream), \
             patch.object(twscrape.API, "search", search), patch.object(XClIdGen, "create", initialize), \
             patch.object(XClIdGenStore, "items", {}), patch.object(sys, "stdout", output), \
             patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO((line * 4).encode()))):
            asyncio.run(scope["serve"]())
        replies = [json.loads(row)["result"] for row in output.getvalue().splitlines()]
        self.assertEqual([r["status"] for r in replies], [200, 200, 403])
        self.assertEqual(replies[-1]["reason"], "upstream-restricted")
        self.assertEqual(calls.count("/fixture.js"), 1)
        with closing(sqlite3.connect(self.db)) as db:
            ledger = db.execute("SELECT value_json FROM settings WHERE key='twscrape:operations'").fetchone()
            self.assertEqual([kind for _, kind in json.loads(ledger[0])], ["support", "search", "search", "search"])

    def test_failed_attempt_and_subsequent_retry_both_count(self):
        attempts = 0

        async def upstream(_self, _request):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise httpx.ConnectError("offline fixture failure")
            return httpx.Response(200, json={"data": {}})

        async def profile(_api, handle):
            async with tws_http.make_client(backend="httpx") as client:
                await client.get("https://x.com/i/api/graphql/fixture/Profile")
            return type("User", (), {"id": 123, "username": handle})()

        now = 2 * DAY
        with patch("time.time", return_value=now / 1000), \
             patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream), patch.object(twscrape.API, "user_by_login", profile):
            self.assertEqual(asyncio.run(scope["live_request"](self.request("profile")))["status"], 503)
            self.assertEqual(asyncio.run(scope["live_request"](self.request("profile")))["status"], 200)
        self.assertEqual(attempts, 2)
        with closing(sqlite3.connect(self.db)) as db:
            self.assertEqual(json.loads(db.execute("SELECT value_json FROM settings WHERE key=?", (scope["REQUEST_KEY"],)).fetchone()[0]), [now, now])

    def test_rate_limit_is_persisted_and_redirects_are_never_followed(self):
        calls = []

        async def upstream(_self, request):
            calls.append(str(request.url))
            return httpx.Response(429, headers={"retry-after": "900"})

        async def profile(_api, handle):
            self.assertEqual(handle, "fixture")
            async with tws_http.make_client(backend="httpx") as client:
                await client.get("https://x.com/")

        request = self.request("profile")
        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream), patch.object(twscrape.API, "user_by_login", profile):
            limited = asyncio.run(scope["live_request"](request))
            held = asyncio.run(scope["live_request"](request))
        self.assertEqual(limited["status"], 429)
        self.assertEqual(limited, held)
        self.assertEqual(calls, ["https://x.com/"])
        self.assertEqual(scope["response_block"](302, {"location": "/account/access"}, 0), (428, None))
        self.assertEqual(scope["response_block"](302, {"location": "/i/flow/login"}, 0), (401, None))

    def test_only_upstream_auth_rejections_report_expiry(self):
        async def profile(_api, _handle):
            async with tws_http.make_client(backend="httpx") as client:
                await client.get("https://x.com/i/api/graphql/fixture/Profile")

        fixtures = [
            (httpx.Response(401), 401, "upstream-auth-rejected"),
            (httpx.Response(200, json={"errors": [{"code": 32}]}), 401, "upstream-auth-rejected"),
            (httpx.Response(403), 403, "upstream-restricted"),
            (httpx.Response(200, content=b'invalid JSON'), 503, "upstream-response-invalid"),
            (httpx.Response(200, stream=httpx.ByteStream(b"x" * (scope["MAX_RESPONSE"] + 1))), 503, "upstream-response-invalid"),
            (httpx.ConnectError("fixture connection failed"), 503, "upstream-network-failure"),
            (httpx.Response(200, json={"data": {}}), 503, "worker-profile-unavailable"),
        ]
        with patch.object(twscrape.API, "user_by_login", profile):
            for response, status, reason in fixtures:
                with self.subTest(reason=reason, status=status):
                    async def upstream(_self, _request):
                        if isinstance(response, Exception):
                            raise response
                        return response

                    with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", upstream):
                        self.assertEqual(asyncio.run(scope["live_request"](self.request("profile"))),
                                         {"status": status, "reason": reason})
        invalid = self.request("profile")
        invalid["credentials"]["csrfToken"] = ""
        self.assertEqual(asyncio.run(scope["live_request"](invalid)),
                         {"status": 503, "reason": "worker-credentials-invalid"})

    def test_parser_errors_are_sanitized_before_any_dump(self):
        from twscrape import models

        async def malformed(_api, _handle):
            with patch("builtins.open", side_effect=AssertionError("unexpected file access")):
                models._write_dump("user", ValueError(), {"private": "fixture"}, {})

        with patch.object(twscrape.API, "user_by_login", malformed):
            self.assertEqual(asyncio.run(scope["live_request"](self.request("profile"))),
                             {"status": 503, "reason": "upstream-response-invalid"})

    def test_compressed_pages_have_an_expanded_size_limit(self):
        def page(body):
            return httpx.Response(200, headers={"content-encoding": "gzip"}, stream=httpx.ByteStream(gzip.compress(body)))

        self.assertEqual(asyncio.run(scope["limited_body"](page(b"fixture"))), b"fixture")
        with self.assertRaises(ValueError):
            asyncio.run(scope["limited_body"](page(b"a" * (scope["MAX_RESPONSE"] + 1))))

    def request(self, operation, **kwargs):
        return {"operation": operation, "db": self.db,
                "credentials": {"handle": "fixture", "authToken": "fixture", "csrfToken": "fixture"}, **kwargs}


if __name__ == "__main__":
    wall, cpu = time.perf_counter(), time.process_time()
    result = unittest.main(argv=sys.argv[:1], exit=False).result
    if "--measure" in sys.argv and sys.platform == "win32":
        import ctypes
        from ctypes import wintypes

        class Counters(ctypes.Structure):
            _fields_ = [("size", wintypes.DWORD), ("faults", wintypes.DWORD)] + [
                (name, ctypes.c_size_t) for name in (
                    "peak", "working", "peak_paged", "paged", "peak_nonpaged", "nonpaged", "pagefile", "peak_pagefile",
                )
            ]

        memory = Counters()
        memory.size = ctypes.sizeof(memory)
        get_process = ctypes.windll.kernel32.GetCurrentProcess
        get_process.restype = wintypes.HANDLE
        get_memory = ctypes.windll.psapi.GetProcessMemoryInfo
        get_memory.argtypes = (wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD)
        if get_memory(get_process(), ctypes.byref(memory), memory.size):
            print(json.dumps({"label": "Python mocked policy suite", "cases": result.testsRun,
                              "elapsedMs": round((time.perf_counter() - wall) * 1000),
                              "cpuMs": round((time.process_time() - cpu) * 1000),
                              "peakWorkingSetMiB": round(memory.peak / 1048576, 2)}))
    sys.exit(not result.wasSuccessful())
