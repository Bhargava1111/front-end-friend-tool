"""Production health check — database, Redis, Celery."""

from __future__ import annotations

import threading
import time
from concurrent.futures import ThreadPoolExecutor

from django.conf import settings
from django.db import connection
from django.http import JsonResponse

_CACHE_TTL_SECONDS = 10
_cache_lock = threading.Lock()
_cache_state: dict = {"expires_at": 0.0, "payload": None, "http_status": 200}


def _check_database() -> str:
    try:
        connection.ensure_connection()
        with connection.cursor() as cursor:
            cursor.execute("SELECT 1")
            cursor.fetchone()
        return "ok"
    except Exception:
        return "error"
    finally:
        connection.close()


def _check_redis() -> str:
    broker = getattr(settings, "CELERY_BROKER_URL", "") or getattr(settings, "REDIS_URL", "")
    if not broker:
        return "skipped"
    try:
        import redis

        client = redis.from_url(broker, socket_connect_timeout=0.5, socket_timeout=0.5)
        client.ping()
        return "ok"
    except Exception:
        return "error"


def _check_celery() -> str:
    if getattr(settings, "CELERY_TASK_ALWAYS_EAGER", False):
        return "eager"
    try:
        from config.celery import app

        replies = app.control.ping(timeout=0.5)
        return "ok" if replies else "error"
    except Exception:
        return "error"


def _run_checks() -> tuple[dict, int]:
    with ThreadPoolExecutor(max_workers=3) as executor:
        database_future = executor.submit(_check_database)
        redis_future = executor.submit(_check_redis)
        celery_future = executor.submit(_check_celery)
        services = {
            "database": database_future.result(),
            "redis": redis_future.result(),
            "celery": celery_future.result(),
            "gunicorn": "ok",
            "nginx": "ok",
        }

    critical = ("database",)
    failed = [name for name in critical if services[name] == "error"]
    status = "ok" if not failed else "degraded"
    http_status = 200 if status == "ok" else 503
    payload = {"status": status, "services": services}
    return payload, http_status


def health_view(_request):
    now = time.monotonic()
    with _cache_lock:
        if _cache_state["payload"] is not None and now < _cache_state["expires_at"]:
            return JsonResponse(_cache_state["payload"], status=_cache_state["http_status"])

    payload, http_status = _run_checks()

    with _cache_lock:
        _cache_state["expires_at"] = time.monotonic() + _CACHE_TTL_SECONDS
        _cache_state["payload"] = payload
        _cache_state["http_status"] = http_status

    return JsonResponse(payload, status=http_status)
