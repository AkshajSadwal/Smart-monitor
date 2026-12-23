"""Local twscrape adapter. Live operations use a guarded, direct transport."""

import asyncio
import json
import os
import re
import sqlite3
import sys
import time
import zlib
from contextlib import aclosing, closing
from datetime import datetime
from email.utils import parsedate_to_datetime
from importlib.metadata import PackageNotFoundError, version


MAX_REQUEST = 160 * 1024
MAX_RESPONSE = 8 * 1024 * 1024
MAX_POSTS = 50
REQUEST_KEY = "twscrape:requests"
HOLD_KEY = "twscrape:hold"
HOUR = 3_600_000
DAY = 24 * HOUR
HOURLY_LIMIT = 60
DAILY_LIMIT = 600
SEARCH_RESERVE = 2
SEARCH_PRIORITY = object()


def package_status():
    try:
        installed = version("twscrape")
    except PackageNotFoundError:
        return {"status": "Package missing"}
    expected = os.path.join(os.path.dirname(__file__), "requirements.txt")
    with open(expected, encoding="utf-8") as requirements:
        if requirements.read().strip() != f"twscrape=={installed}":
            return {"status": "Package version mismatch"}

    os.environ["TWS_TELEMETRY"] = "0"
    from twscrape import API, AccountsPool

    methods = ("search", "search_raw", "tweet_details", "following", "user_by_login", "user_by_id")
    return {
        "status": "Ready",
        "version": installed,
        "limits": {"hour": HOURLY_LIMIT, "day": DAILY_LIMIT},
        "methods": [name for name in methods if callable(getattr(API, name, None))],
        "cookieSetup": callable(getattr(AccountsPool, "add_account_cookies", None)),
    }


def identifier(value):
    if type(value) is int:
        value = str(value)
    return value if isinstance(value, str) and re.fullmatch(r"[0-9]{1,25}", value) else None


def string(value, limit):
    return value[:limit] if isinstance(value, str) and value else None


def count(value):
    return value if type(value) is int and 0 <= value <= 2**53 - 1 else None


def media_metadata(media):
    if not isinstance(media, dict):
        return None
    result = []
    for key, kind in (("photos", "photo"), ("videos", "video"), ("animated", "gif")):
        values = media.get(key)
        if not isinstance(values, list):
            continue
        for item in values[:10]:
            if not isinstance(item, dict):
                continue
            url = string(item.get("url" if key == "photos" else "thumbnailUrl"), 512)
            if url and not url.startswith("https://pbs.twimg.com/"):
                url = None
            result.append({
                "kind": kind, "url": url, "width": count(item.get("width")),
                "height": count(item.get("height")), "alt": string(item.get("altText"), 1000),
                "durationMs": count(item.get("duration")),
            })
    return result[:10]


def normalize_post(post, now):
    if not isinstance(post, dict):
        raise ValueError
    post_id = identifier(post.get("id_str", post.get("id")))
    text = post.get("rawContent")
    if not post_id or not isinstance(text, str) or len(text) > 100_000:
        raise ValueError
    user = post.get("user")
    user = user if isinstance(user, dict) else {}
    author_created = None
    try:
        registered = datetime.fromisoformat(user.get("created", ""))
        if registered.tzinfo is not None:
            date_ms = int(registered.timestamp() * 1000)
            if 0 < date_ms <= now:
                author_created = date_ms
    except (ValueError, OSError, OverflowError, TypeError):
        pass
    handle = user.get("username")
    if not isinstance(handle, str) or not re.fullmatch(r"[A-Za-z0-9_]{1,15}", handle):
        handle = None
    created_at = None
    date = post.get("date")
    if date is not None:
        if not isinstance(date, str):
            raise ValueError
        timestamp = datetime.fromisoformat(date.replace("Z", "+00:00"))
        if timestamp.tzinfo is None:
            raise ValueError
        created_at = int(timestamp.timestamp() * 1000)
        if not 0 <= created_at <= now + 60_000:
            raise ValueError
    if post.get("retweetedTweetIdStr") or post.get("retweetedTweetId") or post.get("retweetedTweet"):
        kind = "repost"
    elif post.get("quotedTweetIdStr") or post.get("quotedTweetId") or post.get("isQuoteStatus"):
        kind = "quote"
    elif post.get("inReplyToTweetIdStr") or post.get("inReplyToTweetId"):
        kind = "reply"
    else:
        kind = "original"
    return {
        "namespace": "x", "id": post_id, "canonicalId": post_id, "text": text,
        "authorId": identifier(user.get("id_str", user.get("id"))),
        "authorCreatedAt": author_created,
        "authorPostCount": count(user.get("statusesCount")) if author_created is not None else None,
        "handle": handle.lower() if handle else None,
        "displayName": string(user.get("displayname"), 100),
        "language": string(post.get("lang"), 16), "createdAt": created_at, "kind": kind,
        "metrics": {
            "likes": count(post.get("likeCount")), "reposts": count(post.get("retweetCount")),
            "replies": count(post.get("replyCount")), "views": count(post.get("viewCount")),
            "quotes": count(post.get("quoteCount")),
        },
        "observedAt": now, "observation": "manual:twscrape", "media": media_metadata(post.get("media")),
    }


def normalize_export(text, now):
    if not isinstance(text, str) or len(text.encode()) > 60 * 1024 or type(now) is not int or now < 0:
        raise ValueError
    lines = [line for line in text.removeprefix("\ufeff").split("\n") if line.strip()]
    if not 1 <= len(lines) <= MAX_POSTS:
        raise ValueError
    return [normalize_post(json.loads(line), now) for line in lines]


def reserve_request(db, now, optional=False, category="other"):
    """Debit an attempt before sending it. Return the earliest retry time at the cap."""
    with closing(sqlite3.connect(db, timeout=2)) as connection, connection:
        connection.execute("BEGIN IMMEDIATE")
        blocked = connection.execute("SELECT value_json FROM settings WHERE key=?", (HOLD_KEY,)).fetchone()
        if blocked and (until := int(blocked[0])) > now:
            return until
        row = connection.execute("SELECT value_json FROM settings WHERE key=?", (REQUEST_KEY,)).fetchone()
        stamps = [stamp for stamp in (json.loads(row[0]) if row else []) if stamp + DAY > now]
        hourly = [stamp for stamp in stamps if stamp + HOUR > now]
        hold = max(hourly[-HOURLY_LIMIT] + HOUR if len(hourly) >= HOURLY_LIMIT else 0,
                   stamps[-DAILY_LIMIT] + DAY if len(stamps) >= DAILY_LIMIT else 0)
        if hold:
            return hold
        if optional and (len(hourly) >= HOURLY_LIMIT - SEARCH_RESERVE or len(stamps) >= DAILY_LIMIT - SEARCH_RESERVE):
            return SEARCH_PRIORITY
        # Companion diagnostics only. The shared rolling ledger remains authoritative.
        key = "twscrape:operations"
        row = connection.execute("SELECT value_json FROM settings WHERE key=?", (key,)).fetchone()
        history = [item for item in (json.loads(row[0]) if row else []) if item[0] + DAY > now]
        history.append([now, category])
        connection.execute("INSERT INTO settings(key,value_json) VALUES (?,?) "
                           "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                           (key, json.dumps(history[-DAILY_LIMIT:])))
        stamps.append(now)
        stamps.sort()
        connection.execute("INSERT INTO settings(key,value_json) VALUES (?,?) "
                           "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",
                           (REQUEST_KEY, json.dumps(stamps)))
        return None


def remember_hold(db, until, reason=None):
    with closing(sqlite3.connect(db, timeout=2)) as connection, connection:
        connection.execute("INSERT INTO settings(key,value_json) VALUES (?,?) "
                           "ON CONFLICT(key) DO UPDATE SET value_json=CAST(max(CAST(settings.value_json AS INTEGER), "
                           "CAST(excluded.value_json AS INTEGER)) AS TEXT)", (HOLD_KEY, str(until)))
        if reason:
            connection.execute("INSERT INTO settings(key,value_json) VALUES (?,?) "
                               "ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json "
                               "WHERE CAST(json_extract(settings.value_json,'$[0]') AS INTEGER)<=?",
                               ("twscrape:hold-source", json.dumps([until, reason]), until))


def hold_reason(db, until):
    with closing(sqlite3.connect(db, timeout=2)) as connection:
        row = connection.execute("SELECT value_json FROM settings WHERE key='twscrape:hold-source'").fetchone()
        if row and json.loads(row[0]) == [until, "upstream-rate-limited"]:
            return "upstream-rate-limited"
        return "capacity-exhausted"


def response_block(status, headers, now):
    if status == 429 or headers.get("x-rate-limit-remaining") == "0":
        retry = headers.get("retry-after", "")
        reset = headers.get("x-rate-limit-reset", "")
        retry_at = now + 15 * 60_000
        try:
            if retry.isascii() and retry.isdecimal() and len(retry) <= 10:
                retry_at = now + int(retry) * 1000
            elif retry:
                retry_at = int(parsedate_to_datetime(retry).timestamp() * 1000)
        except (ValueError, OverflowError, OSError):
            pass
        return 429, max(now + 60_000, retry_at, int(reset) * 1000 if reset.isascii() and reset.isdecimal() and len(reset) <= 12 else 0)
    location = headers.get("location", "")
    if headers.get("cf-mitigated") == "challenge" or "/account/access" in location or "/i/flow/verify" in location:
        return 428, None
    if status == 401 or "/i/flow/login" in location or location.endswith("/login"):
        return 401, None
    if status in (403, 451):
        return 403, None
    return None


async def limited_body(response):
    # Limit both transferred and expanded bytes before handing an upstream page to the parser.
    if response.is_stream_consumed:
        if len(response.content) > MAX_RESPONSE:
            raise ValueError
        return response.content
    encoding = response.headers.get("content-encoding", "identity").lower()
    if encoding not in ("identity", "gzip", "deflate"):
        raise ValueError
    decoder = None if encoding == "identity" else zlib.decompressobj(31 if encoding == "gzip" else 15)
    result = bytearray()
    transferred = 0
    async for chunk in response.aiter_raw():
        transferred += len(chunk)
        if transferred > MAX_RESPONSE:
            raise ValueError
        data = decoder.decompress(chunk, MAX_RESPONSE - len(result) + 1) if decoder else chunk
        if len(result) + len(data) > MAX_RESPONSE:
            raise ValueError
        result.extend(data)
    if decoder and (not decoder.eof or decoder.unused_data):
        raise ValueError
    return bytes(result)


async def live_request(request, pool=None, stats=None):
    if package_status()["status"] != "Ready":
        return {"status": 503, "reason": "worker-unavailable"}
    import httpx
    from twscrape import API, Account, AccountsPool, AbortReqError, XClIdParseError, set_log_level
    from twscrape import http as transport_module, models

    os.environ["TWS_HTTP_BACKEND"] = "httpx"
    os.environ.pop("TWS_PROXY", None)
    os.environ.pop("SSLKEYLOGFILE", None)
    set_log_level("CRITICAL")
    operation, db, credentials = request["operation"], request["db"], request["credentials"]
    if operation not in ("profile", "search", "lookup", "following") or not isinstance(db, str):
        raise ValueError
    handle, auth, csrf = credentials["handle"], credentials["authToken"], credentials["csrfToken"]
    if not re.fullmatch(r"[A-Za-z0-9_]{1,15}", handle) or not all(
        isinstance(value, str) and re.fullmatch(r"[!-~]{1,1024}", value) for value in (auth, csrf)
    ):
        return {"status": 503, "reason": "worker-credentials-invalid"}
    account = Account(username=handle, password="_", email="", email_password="", user_agent="SmartMonitor/0.1",
                      active=True, cookies={"auth_token": auth, "ct0": csrf})
    lock = asyncio.Lock()
    blocked = None
    pages = 0

    class Stop(AbortReqError):
        pass

    def stop(status, retry=None, reason=None):
        nonlocal blocked
        blocked = {"status": status, **({"retryAt": retry} if retry else {})}
        if reason:
            blocked["reason"] = reason
        if status == 429 and retry:
            remember_hold(db, retry, reason)
        raise Stop()

    # The pinned parser otherwise writes raw account responses into a shared temp directory.
    def reject_parse_error(*_args):
        stop(503, reason="upstream-response-invalid")

    original_dump = models._write_dump
    models._write_dump = reject_parse_error

    attempts = set()
    page_bodies = set()

    class GuardedTransport(httpx.AsyncBaseTransport):
        def __init__(self):
            self.transport = pool if pool is not None else httpx.AsyncHTTPTransport(retries=0, trust_env=False)

        async def aclose(self):
            if pool is None:
                await self.transport.aclose()

        async def handle_async_request(self, outbound):
            nonlocal pages
            async with lock:
                if blocked:
                    raise Stop()
                url = outbound.url
                static = url.host == "abs.twimg.com" and url.path.endswith(".js")
                if url.scheme != "https" or url.port not in (None, 443) or (url.host != "x.com" and not static):
                    stop(403, reason="upstream-restricted")
                if outbound.method != "GET" or url.path.startswith(("/i/flow/", "/account/access")):
                    stop(428, reason="upstream-verification")
                if static:
                    for name in ("cookie", "authorization", "x-csrf-token"):
                        outbound.headers.pop(name, None)
                search = operation == "search" and "/graphql/" in url.path
                if search and pages >= 2:
                    stop(206)
                now = int(time.time() * 1000)
                fingerprint = hash(url.raw_path)
                category = operation if "/graphql/" in url.path else "support"
                if fingerprint in attempts:
                    category = "retry"
                attempts.add(fingerprint)
                hold = reserve_request(db, now, optional=operation in ("lookup", "following"), category=category)
                if hold is SEARCH_PRIORITY:
                    stop(204)
                if hold:
                    stop(429, hold, hold_reason(db, hold))
                pages += int(search)
                if stats is not None:
                    stats["attempted"] = pages
                try:
                    outbound.headers["accept-encoding"] = "gzip, deflate"
                    response = await self.transport.handle_async_request(outbound)
                    try:
                        limited = response_block(response.status_code, response.headers, int(time.time() * 1000))
                        if limited:
                            status, retry = limited
                            if static and status == 401:
                                stop(403, reason="upstream-restricted")
                            reason = {401: "upstream-auth-rejected", 403: "upstream-restricted",
                                      428: "upstream-verification", 429: "upstream-rate-limited"}[status]
                            stop(status, retry, reason)
                        if 300 <= response.status_code < 400 and not static:
                            stop(403, reason="upstream-restricted")
                        if "/graphql/" in url.path and response.status_code >= 400:
                            stop(503, reason="upstream-error")
                        try:
                            body = await limited_body(response)
                        except (ValueError, zlib.error):
                            stop(503, reason="upstream-response-invalid")
                        headers = response.headers.copy()
                        headers.pop("content-encoding", None)
                        headers.pop("content-length", None)
                        buffered = httpx.Response(response.status_code, headers=headers, content=body,
                                                  extensions=response.extensions)
                        if "/graphql/" in url.path:
                            if "text/html" in response.headers.get("content-type", ""):
                                stop(428, reason="upstream-verification")
                            try:
                                data = buffered.json()
                                errors = data.get("errors", []) if isinstance(data, dict) else None
                                if not isinstance(errors, list):
                                    raise ValueError
                                codes = {error.get("code") for error in errors if isinstance(error, dict) and type(error.get("code")) is int}
                            except ValueError:
                                stop(503, reason="upstream-response-invalid")
                            if codes & {32, 89, 215}:
                                stop(401, reason="upstream-auth-rejected")
                            if codes & {64, 63, 326}:
                                stop(403, reason="upstream-restricted")
                            if 88 in codes:
                                stop(429, now + 15 * 60_000, "upstream-rate-limited")
                            if search and stats is not None:
                                if errors and not data.get("data"):
                                    stop(503, reason="upstream-error")
                                if not isinstance(data.get("data"), dict):
                                    stop(503, reason="upstream-response-invalid")
                                stats["received"] += 1
                                digest = hash(body)
                                if digest in page_bodies:
                                    stats["samePage"] = True
                                    stop(206)
                                page_bodies.add(digest)
                                if errors:
                                    stats["limited"] = True
                        return buffered
                    finally:
                        await response.aclose()
                except httpx.TransportError:
                    stop(503, reason="upstream-network-failure")

    class PlainClient(transport_module.HttpxClient):
        def __init__(self, *, proxy=None, headers=None, seed=None):
            if proxy is not None:
                stop(403, reason="upstream-restricted")
            self._httpx = httpx
            self._client = httpx.AsyncClient(headers=headers, trust_env=False, follow_redirects=False,
                                             transport=GuardedTransport(), timeout=7)

    class SingleSession(AccountsPool):
        async def get_for_queue_or_wait(self, queue):
            if blocked or not account.active:
                raise Stop()
            return account

        async def unlock(self, *args):
            pass

        async def lock_until(self, username, queue, reset_at, req_count=0):
            stop(429, reset_at * 1000, "upstream-rate-limited")

        async def mark_inactive(self, _username, message):
            account.active = False
            if message == "Logged-out X web app":
                stop(401, reason="upstream-logged-out-page")
            if message == "Missing authentication cookies":
                stop(503, reason="worker-credentials-invalid")
            stop(403, reason="worker-account-inactive")

    original_client = transport_module.HttpxClient
    transport_module.HttpxClient = PlainClient
    api = API(SingleSession(raise_when_no_account=True))
    now = int(time.time() * 1000)
    items = {}
    try:
        if operation == "profile":
            user = await api.user_by_login(handle)
            return ({"status": 200, "id": str(user.id), "handle": user.username} if user
                    else {"status": 503, "reason": "worker-profile-unavailable"})
        if operation == "search":
            query = request["query"]
            if not isinstance(query, str) or not 1 <= len(query) <= 500:
                raise ValueError
            async with aclosing(api.search(query, limit=40)) as posts:
                async for post in posts:
                    if stats is not None:
                        stats["raw"] += 1
                        if post.id_str in items:
                            stats["repeated"] += 1
                    items[post.id_str] = normalize_post(json.loads(post.json()), now)
                    if len(items) >= 40:
                        break
        elif operation == "lookup":
            ids = request["ids"]
            if not isinstance(ids, list) or not 1 <= len(ids) <= 3 or not all(identifier(value) for value in ids):
                raise ValueError
            for post_id in ids:
                post = await api.tweet_details(int(post_id))
                if post:
                    items[post.id_str] = normalize_post(json.loads(post.json()), now)
        else:
            account_id = identifier(request["accountId"])
            if not account_id:
                raise ValueError
            async with aclosing(api.following(int(account_id), limit=100)) as following:
                return {"status": 200, "following": [str(user.id) async for user in following]}
    except Stop:
        if blocked and blocked["status"] != 206:
            return blocked
        if not blocked:
            return {"status": 403, "reason": "worker-account-inactive"}
    except XClIdParseError as error:
        if blocked:
            return blocked
        if "challenge" in str(error).casefold():
            return {"status": 428, "reason": "upstream-verification"}
        return {"status": 503, "reason": "upstream-response-invalid"}
    except Exception:
        return blocked or {"status": 503, "reason": "worker-request-failed"}
    finally:
        transport_module.HttpxClient = original_client
        models._write_dump = original_dump
    if blocked and blocked["status"] != 206:
        return blocked
    if operation == "search" and stats is not None:
        if not stats["received"]:
            return {"status": 503, "reason": "upstream-response-invalid"}
        stats["limited"] = bool(stats["limited"] or blocked or len(items) == 40)
    return {"status": 200, "items": list(items.values())}


async def serve():
    # One anonymous pipe per binding. Only the pinned library's own initialization
    # cache and the network pool survive. Every operation gets a fresh policy guard.
    if package_status()["status"] != "Ready":
        return
    import httpx
    import hashlib
    binding = None
    async with httpx.AsyncHTTPTransport(retries=0, trust_env=False) as pool:
        while True:
            raw = sys.stdin.buffer.readline(MAX_REQUEST + 1)
            if not raw or len(raw) > MAX_REQUEST or not raw.endswith(b"\n"):
                return
            request = json.loads(raw)
            if request.get("action") != "live":
                return
            identity = hashlib.sha256(json.dumps([request["db"], request["credentials"]], sort_keys=True).encode()).digest()
            if binding is not None and identity != binding:
                return
            binding = identity
            stats = dict(attempted=0, received=0, raw=0, repeated=0, limited=False)
            result = await live_request(request, pool, stats)
            if request["operation"] == "search":
                result["pages"] = stats
            print(json.dumps({"result": result}, ensure_ascii=True, allow_nan=False), flush=True)
            if result["status"] != 200:
                return
            del raw, request, result


def main():
    if sys.argv[1:] == ["--serve"]:
        try:
            asyncio.run(serve())
        except Exception:
            pass  # Never emit request details or exception traces to the parent.
        return
    response = {"error": "Invalid request"}
    try:
        raw = sys.stdin.buffer.read(MAX_REQUEST + 1)
        if len(raw) > MAX_REQUEST:
            raise ValueError
        request = json.loads(raw)
        if request == {"action": "status"}:
            response = {"result": package_status()}
        elif isinstance(request, dict) and request.keys() == {"action", "text", "now"} and request["action"] == "normalize":
            response = {"result": normalize_export(request["text"], request["now"])}
        elif isinstance(request, dict) and request.get("action") == "live" and {"operation", "db", "credentials"} <= request.keys():
            response = {"result": asyncio.run(live_request(request))}
    except (ValueError, OverflowError, RecursionError, OSError):
        pass
    except Exception:
        response = {"error": "Worker unavailable"}
    print(json.dumps(response, ensure_ascii=True, allow_nan=False))


if __name__ == "__main__":
    main()
