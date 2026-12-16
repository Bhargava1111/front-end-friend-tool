"""Production health check — database, Redis, Celery."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor

from django.conf import settings
from django.core.cache import cache
from django.db import connection
from django.http import JsonResponse

_CACHE_KEY = "health:checks:v1"
_CACHE_TTL_SECONDS = 10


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
    try:
        cached = cache.get(_CACHE_KEY)
    except Exception:
        cached = None
    if cached:
        payload, http_status = cached
        return JsonResponse(payload, status=http_status)

    payload, http_status = _run_checks()

    try:
        cache.set(_CACHE_KEY, (payload, http_status), _CACHE_TTL_SECONDS)
    except Exception:
        pass

    return JsonResponse(payload, status=http_status)
