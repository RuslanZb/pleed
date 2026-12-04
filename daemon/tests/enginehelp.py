"""Helpers the engine tests share."""

from __future__ import annotations

import httpx
import numpy as np

from pleed import secrets
from pleed.engines.openai_api import OpenAIEngine

SILENCE = np.zeros(16_000, np.float32)


def parse_multipart(request: httpx.Request) -> dict[str, bytes]:
    boundary = request.headers["content-type"].split("boundary=")[1].encode()
    parts = {}
    for chunk in request.content.split(b"--" + boundary)[1:-1]:
        head, _, body = chunk.partition(b"\r\n\r\n")
        name = head.split(b'name="')[1].split(b'"')[0].decode()
        parts[name] = body[:-2] if body.endswith(b"\r\n") else body
    return parts


def openai_engine(handler, **options) -> tuple[OpenAIEngine, list[float], list[httpx.Request]]:
    secrets.set("openai", "sk-secret-123")
    sleeps: list[float] = []
    requests: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return handler(request, len(requests))

    engine = OpenAIEngine(options)
    engine._transport = httpx.MockTransport(record)
    engine._sleep = sleeps.append
    return engine, sleeps, requests
