"""The Groq, Deepgram and ElevenLabs engines (mocked HTTP) and what every cloud engine shares."""

from __future__ import annotations

import logging
import sys
import wave
from collections.abc import Callable
from io import BytesIO

import httpx
import numpy as np
import pytest
from enginehelp import SILENCE, openai_engine, parse_multipart

from pleed import engines, install_method, secrets
from pleed.engines.base import Engine, PermanentEngineError
from pleed.engines.deepgram import DeepgramEngine
from pleed.engines.elevenlabs import ElevenLabsEngine
from pleed.engines.groq import GroqEngine

TONE = (np.sin(np.linspace(0, 200, 8000)) * 0.5).astype(np.float32)


def groq_ok(text="привет"):
    return httpx.Response(200, json={"text": text, "segments": [{"start": 0.0, "end": 0.5, "text": text}]})


def deepgram_ok(text="привет"):
    return httpx.Response(200, json={"results": {"channels": [{"alternatives": [{"transcript": text}]}]}})


def elevenlabs_ok(text="привет"):
    return httpx.Response(200, json={"language_code": "rus", "text": text, "words": []})


def openai_style_error(status, message="", code="", **headers):
    return httpx.Response(status, json={"error": {"message": message, "code": code}}, headers=headers)


def deepgram_error(status, message="", code="", **headers):
    return httpx.Response(
        status, json={"err_code": code, "err_msg": message, "request_id": "r"}, headers=headers
    )


def elevenlabs_error(status, message="", code="", **headers):
    return httpx.Response(status, json={"detail": {"status": code, "message": message}}, headers=headers)


# name -> (class, success response, error response, header that carries the key, its value prefix)
PROVIDERS = {
    "groq": (GroqEngine, groq_ok, openai_style_error, "authorization", "Bearer "),
    "deepgram": (DeepgramEngine, deepgram_ok, deepgram_error, "authorization", "Token "),
    "elevenlabs": (ElevenLabsEngine, elevenlabs_ok, elevenlabs_error, "xi-api-key", ""),
}
EVERY = pytest.mark.parametrize("name", list(PROVIDERS))


def make(name: str, handler: Callable[[httpx.Request, int], httpx.Response], **options):
    cls = PROVIDERS[name][0]
    secrets.set(name, "key-secret-123")
    sleeps: list[float] = []
    requests: list[httpx.Request] = []

    def record(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return handler(request, len(requests))

    engine = cls(options)
    engine._transport = httpx.MockTransport(record)
    engine._sleep = sleeps.append
    return engine, sleeps, requests


# ---------------------------------------------------------------- registry and metadata


@EVERY
def test_registered_as_a_cloud_engine_that_names_its_provider(name):
    cls = PROVIDERS[name][0]
    assert engines.registry[name] is cls
    assert isinstance(cls(), Engine)
    info = cls().info
    assert (info.name, info.kind, info.needs_key) == (name, "cloud", name)
    assert info.provider == {"groq": "Groq", "deepgram": "Deepgram", "elevenlabs": "ElevenLabs"}[name]
    assert info.platforms == ["any"] and info.languages == "*"


@EVERY
def test_available_asks_for_the_key_named_after_the_engine(name):
    cls = PROVIDERS[name][0]
    assert cls().available() == (False, f"no API key: run pleed engines key {name}")
    secrets.set(name, "k")
    assert cls().available() == (True, "")


@EVERY
def test_a_missing_httpx_names_the_extra(name, monkeypatch):
    def unknown(extra):
        raise OSError("cannot tell")

    monkeypatch.setitem(sys.modules, "httpx", None)
    monkeypatch.setattr(install_method, "current_plan", unknown)
    ok, why = PROVIDERS[name][0]().available()
    assert not ok and why == f"httpx is not installed: pip install 'pleed[{name}]'"


@EVERY
def test_prepare_checks_a_key_exists_and_names_the_provider(name):
    cls = PROVIDERS[name][0]
    with pytest.raises(PermanentEngineError, match=f"no API key: run pleed engines key {name}"):
        cls().prepare(lambda *a: None)
    secrets.set(name, "k")
    seen: list[str] = []
    cls().prepare(lambda done, total, message: seen.append(message))
    assert seen == [f"{cls.info.provider} API key found"]


def test_describe_all_lists_them_with_their_provider():
    from pleed.config import Settings

    rows = {r["name"]: r for r in engines.describe_all(Settings())}
    for name, provider in (("groq", "Groq"), ("deepgram", "Deepgram"), ("elevenlabs", "ElevenLabs")):
        assert rows[name]["kind"] == "cloud" and rows[name]["provider"] == provider
        assert rows[name]["key_set"] is False and rows[name]["model_cached"] is None


# ---------------------------------------------------------------- what every engine shares


@EVERY
def test_empty_audio_makes_no_request(name):
    engine, _, requests = make(name, lambda r, n: PROVIDERS[name][1]())
    assert engine.transcribe(np.zeros(0, np.float32), "en") == ""
    assert requests == []


@EVERY
@pytest.mark.parametrize("status", [401, 403])
def test_a_rejected_key_is_permanent_and_never_logged(name, status, caplog):
    engine, sleeps, requests = make(name, lambda r, n: httpx.Response(status, json={}))
    with (
        caplog.at_level(logging.DEBUG),
        pytest.raises(PermanentEngineError, match=f"{name}: API key rejected"),
    ):
        engine.transcribe(SILENCE, "en")
    assert len(requests) == 1 and sleeps == []
    assert "key-secret-123" not in caplog.text


@EVERY
@pytest.mark.parametrize("status", [429, 500, 502, 503])
def test_retryable_statuses_are_retried_with_backoff(name, status):
    engine, sleeps, requests = make(
        name, lambda r, n: PROVIDERS[name][2](status, "busy") if n < 3 else PROVIDERS[name][1]("fine")
    )
    assert engine.transcribe(SILENCE, "en") == "fine"
    assert len(requests) == 3 and sleeps == [1.0, 2.0]


@EVERY
def test_gives_up_after_three_tries_with_a_plain_error(name):
    engine, sleeps, requests = make(name, lambda r, n: httpx.Response(503, text="down"))
    with pytest.raises(RuntimeError, match=f"{name}: HTTP 503 after 3 tries") as err:
        engine.transcribe(SILENCE, "en")
    assert not isinstance(err.value, PermanentEngineError)
    assert len(requests) == 3 and len(sleeps) == 2


@EVERY
def test_timeouts_are_retried(name):
    def handler(request, n):
        if n == 1:
            raise httpx.ReadTimeout("slow", request=request)
        return PROVIDERS[name][1]("fine")

    engine, sleeps, requests = make(name, handler)
    assert engine.transcribe(SILENCE, "en") == "fine"
    assert len(requests) == 2 and sleeps == [1.0]


@EVERY
@pytest.mark.parametrize("status", [400, 413, 422])
def test_a_bad_call_fails_that_call_only(name, status):
    engine, sleeps, requests = make(name, lambda r, n: PROVIDERS[name][2](status, "Audio file is too short"))
    with pytest.raises(RuntimeError, match="Audio file is too short") as err:
        engine.transcribe(SILENCE, "en")
    assert not isinstance(err.value, PermanentEngineError)
    assert len(requests) == 1 and sleeps == []


@EVERY
def test_an_exhausted_balance_is_permanent_not_retried(name):
    engine, sleeps, requests = make(name, lambda r, n: PROVIDERS[name][2](402, "Insufficient credits"))
    with pytest.raises(PermanentEngineError, match="Insufficient credits"):
        engine.transcribe(SILENCE, "en")
    assert len(requests) == 1 and sleeps == []


@EVERY
def test_a_non_json_success_body_is_a_plain_error(name):
    engine, _, _ = make(name, lambda r, n: httpx.Response(200, text="<html>"))
    with pytest.raises(RuntimeError, match=f"{name}: unexpected response body") as err:
        engine.transcribe(SILENCE, "en")
    assert not isinstance(err.value, PermanentEngineError)


@EVERY
def test_without_a_key_fails_permanently_at_transcribe(name):
    with pytest.raises(PermanentEngineError, match="no API key"):
        PROVIDERS[name][0]().transcribe(SILENCE, "en")


@EVERY
def test_the_key_goes_in_the_documented_header(name):
    engine, _, requests = make(name, lambda r, n: PROVIDERS[name][1]())
    engine.transcribe(SILENCE, "en")
    header, prefix = PROVIDERS[name][3:]
    assert requests[0].headers[header] == prefix + "key-secret-123"


@EVERY
@pytest.mark.parametrize(
    "answer",
    [
        lambda err: err(401, "bad key key-secret-123", "x"),
        lambda err: err(403, "bad key key-secret-123", "x"),
        lambda err: err(402, "key-secret-123 has no credits", "x"),
        lambda err: err(400, "invalid key-secret-123", "x"),
        lambda err: err(404, "model not found for key-secret-123", ""),
        lambda err: err(503, "key-secret-123"),  # retried, then the plain error of the last try
    ],
)
def test_the_key_is_in_no_error_message_and_no_log_even_if_the_provider_echoes_it(name, answer, caplog):
    error = PROVIDERS[name][2]
    engine, _, _ = make(name, lambda r, n: answer(error))
    with caplog.at_level(logging.DEBUG), pytest.raises(Exception) as err:  # noqa: PT011 - any class of failure
        engine.transcribe(SILENCE, "en")
    text = " ".join([str(err.value), repr(err.value), caplog.text, str(err.value.__cause__ or "")])
    assert "key-secret-123" not in text


@EVERY
def test_a_timeout_error_carries_no_key(name, caplog):
    def handler(request, n):
        raise httpx.ConnectError("connect failed for key-secret-123", request=request)

    engine, _, _ = make(name, handler)
    with caplog.at_level(logging.DEBUG), pytest.raises(RuntimeError) as err:
        engine.transcribe(SILENCE, "en")
    assert "key-secret-123" not in str(err.value) + caplog.text


def test_openai_http_402_is_permanent_like_the_others():
    engine, sleeps, requests = openai_engine(lambda r, n: openai_style_error(402, "Payment required"))
    with pytest.raises(PermanentEngineError, match="openai: Payment required"):
        engine.transcribe(SILENCE, "en")
    assert len(requests) == 1 and sleeps == []


# ---------------------------------------------------------------- Groq


def test_groq_request_shape():
    engine, _, requests = make("groq", lambda r, n: groq_ok(" привет мир "))
    assert engine.transcribe(TONE, "ru") == "привет мир"
    [request] = requests
    assert request.method == "POST"
    assert str(request.url) == "https://api.groq.com/openai/v1/audio/transcriptions"
    parts = parse_multipart(request)
    assert parts["model"] == b"whisper-large-v3-turbo" and parts["language"] == b"ru"
    assert parts["response_format"] == b"verbose_json" and parts["temperature"] == b"0"
    with wave.open(BytesIO(parts["file"])) as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()) == (16_000, 1, 2, 8000)


def test_groq_language_is_sent_only_when_set_and_model_is_an_option():
    engine, _, requests = make("groq", lambda r, n: groq_ok(), model="whisper-large-v3")
    engine.transcribe(TONE, None)
    parts = parse_multipart(requests[0])
    assert "language" not in parts and parts["model"] == b"whisper-large-v3"


def test_groq_drops_segments_the_model_thinks_are_not_speech():
    body = {
        "text": "ignored when there are segments",
        "segments": [
            {"text": " привет", "no_speech_prob": 0.01, "avg_logprob": -0.2},
            {"text": " Спасибо за просмотр", "no_speech_prob": 0.9, "avg_logprob": -1.5},
            {"text": "  ", "no_speech_prob": 0.0, "avg_logprob": 0.0},
            {
                "text": " мир",
                "no_speech_prob": 0.9,
                "avg_logprob": -0.3,
            },  # sure of the words
        ],
    }
    engine, _, _ = make("groq", lambda r, n: httpx.Response(200, json=body))
    assert engine.transcribe(TONE, "ru") == "привет мир"


def test_groq_falls_back_to_the_text_field_without_segments():
    engine, _, _ = make("groq", lambda r, n: httpx.Response(200, json={"text": " plain "}))
    assert engine.transcribe(TONE, "en") == "plain"


@pytest.mark.parametrize(("status", "code"), [(400, "model_decommissioned"), (404, "model_not_found")])
def test_groq_a_retired_or_unknown_model_is_permanent(status, code):
    engine, _, requests = make(
        "groq", lambda r, n: openai_style_error(status, "The model has been removed", code)
    )
    with pytest.raises(PermanentEngineError, match="groq: The model has been removed"):
        engine.transcribe(TONE, "en")
    assert len(requests) == 1


# ---------------------------------------------------------------- Deepgram


def test_deepgram_request_shape():
    engine, _, requests = make("deepgram", lambda r, n: deepgram_ok(" привет мир "))
    assert engine.transcribe(TONE, "ru") == "привет мир"
    [request] = requests
    assert request.method == "POST"
    assert (request.url.scheme, request.url.host, request.url.path) == (
        "https",
        "api.deepgram.com",
        "/v1/listen",
    )
    assert dict(request.url.params) == {"model": "nova-3", "language": "ru", "smart_format": "true"}
    assert request.headers["content-type"] == "audio/wav"
    with wave.open(BytesIO(request.content)) as w:  # the body is the WAV itself, not a form
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()) == (16_000, 1, 2, 8000)


def test_deepgram_detects_the_language_when_none_is_given_and_takes_a_model_option():
    engine, _, requests = make("deepgram", lambda r, n: deepgram_ok(), model="nova-2")
    engine.transcribe(TONE, None)
    assert dict(requests[0].url.params) == {
        "model": "nova-2",
        "detect_language": "true",
        "smart_format": "true",
    }


def test_deepgram_silence_comes_back_as_an_empty_text():
    engine, _, _ = make("deepgram", lambda r, n: deepgram_ok(""))
    assert engine.transcribe(TONE, "en") == ""


def test_deepgram_an_answer_without_channels_is_an_empty_text():
    engine, _, _ = make("deepgram", lambda r, n: httpx.Response(200, json={"results": {"channels": []}}))
    assert engine.transcribe(TONE, "en") == ""


def test_deepgram_a_project_without_access_to_the_model_is_permanent_with_the_providers_words():
    engine, _, requests = make(
        "deepgram",
        lambda r, n: deepgram_error(403, "Project lacks access to the model", "INSUFFICIENT_PERMISSIONS"),
    )
    with pytest.raises(PermanentEngineError, match="deepgram: Project lacks access to the model"):
        engine.transcribe(TONE, "en")
    assert len(requests) == 1


def test_deepgram_an_interrupted_upload_is_a_bad_call_not_a_dead_engine():
    engine, sleeps, requests = make(
        "deepgram",
        lambda r, n: deepgram_error(422, "Audio upload was incomplete", "ASR_UNPROCESSABLE_ENTITY"),
    )
    with pytest.raises(RuntimeError, match="Audio upload was incomplete") as err:
        engine.transcribe(TONE, "en")
    assert not isinstance(err.value, PermanentEngineError) and len(requests) == 1 and sleeps == []


# ---------------------------------------------------------------- ElevenLabs


def test_elevenlabs_request_shape():
    engine, _, requests = make("elevenlabs", lambda r, n: elevenlabs_ok(" привет мир "))
    assert engine.transcribe(TONE, "ru") == "привет мир"
    [request] = requests
    assert request.method == "POST" and str(request.url) == "https://api.elevenlabs.io/v1/speech-to-text"
    assert request.headers["content-type"].startswith("multipart/form-data; boundary=")
    parts = parse_multipart(request)
    assert parts["model_id"] == b"scribe_v3" and parts["language_code"] == b"ru"
    assert parts["timestamps_granularity"] == b"none"
    assert parts["tag_audio_events"] == b"false" and parts["diarize"] == b"false"
    with wave.open(BytesIO(parts["file"])) as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()) == (16_000, 1, 2, 8000)


def test_elevenlabs_language_is_sent_only_when_set_and_model_is_an_option():
    engine, _, requests = make("elevenlabs", lambda r, n: elevenlabs_ok(), model="scribe_v2")
    engine.transcribe(TONE, None)
    parts = parse_multipart(requests[0])
    assert "language_code" not in parts and parts["model_id"] == b"scribe_v2"


def test_elevenlabs_an_exhausted_quota_is_permanent_even_though_it_comes_as_401():
    engine, sleeps, requests = make(
        "elevenlabs", lambda r, n: elevenlabs_error(401, "You have no credits left", "quota_exceeded")
    )
    with pytest.raises(PermanentEngineError, match="elevenlabs: You have no credits left"):
        engine.transcribe(TONE, "en")
    assert len(requests) == 1 and sleeps == []


def test_elevenlabs_a_validation_error_list_is_readable():
    body = {"detail": [{"loc": ["body", "model_id"], "msg": "Field required", "type": "missing"}]}
    engine, _, _ = make("elevenlabs", lambda r, n: httpx.Response(422, json=body))
    with pytest.raises(RuntimeError, match="elevenlabs: Field required"):
        engine.transcribe(TONE, "en")


def test_elevenlabs_concurrency_limit_is_retried():
    engine, sleeps, requests = make(
        "elevenlabs",
        lambda r, n: (
            elevenlabs_error(429, "Too many concurrent requests", "too_many_concurrent_requests")
            if n == 1
            else elevenlabs_ok("fine")
        ),
    )
    assert engine.transcribe(TONE, "en") == "fine"
    assert len(requests) == 2 and sleeps == [1.0]


@pytest.mark.parametrize(
    "message",
    [
        "Rate limit reached on seconds of audio per day (ASD): Limit 28800, Used 28800",
        "Rate limit reached on requests per day (RPD): Limit 2000, Used 2000",
        "Daily limit exhausted",
    ],
)
def test_groq_an_exhausted_daily_limit_is_permanent_for_the_run(message):
    engine, sleeps, requests = make(
        "groq", lambda r, n: openai_style_error(429, message, "rate_limit_exceeded")
    )
    with pytest.raises(PermanentEngineError, match="groq: Rate limit|groq: Daily"):
        engine.transcribe(TONE, "en")
    assert len(requests) == 1 and sleeps == []


@pytest.mark.parametrize(
    "message",
    [
        "Rate limit reached for model `whisper-large-v3-turbo` on requests per minute (RPM): Limit 20",
        "Rate limit reached on seconds of audio per hour (ASH): Limit 7200",
        "slow down",
    ],
)
def test_groq_a_normal_rate_limit_is_retried(message):
    engine, sleeps, requests = make(
        "groq",
        lambda r, n: (
            openai_style_error(429, message, "rate_limit_exceeded", **{"retry-after": "2"})
            if n == 1
            else groq_ok("fine")
        ),
    )
    assert engine.transcribe(TONE, "en") == "fine"
    assert len(requests) == 2 and sleeps == [2.0]
