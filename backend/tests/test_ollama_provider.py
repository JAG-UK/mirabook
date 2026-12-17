"""Tests for how the Ollama provider shapes its request.

The interesting part is the per-family system-prompt handling: getting it wrong
does not raise, it just quietly produces worse translations.
"""

import httpx
import pytest

from app.translate.base import TRANSLATE_SYSTEM
from app.translate.ollama import ModelUnavailable, OllamaProvider


def provider(model: str) -> OllamaProvider:
    return OllamaProvider("http://localhost:11434", model)


def test_model_id_identifies_backend_model_and_prompt_version():
    assert provider("gemma4:31b").model_id.startswith("ollama:gemma4:31b#p")


@pytest.mark.parametrize(
    "model",
    [
        "gemma:7b",
        "gemma2:27b",
        "gemma3:27b",
        "translategemma:4b",
        "translategemma:12b",
        "translategemma:27b",
    ],
)
def test_legacy_gemma_gets_the_system_prompt_folded_into_the_user_turn(model):
    """Gemma 1-3 only know `user` and `model` turns."""
    messages = provider(model)._messages("SYSTEM", "USER")
    assert messages == [{"role": "user", "content": "SYSTEM\n\nUSER"}]


@pytest.mark.parametrize("model", ["gemma4:31b", "gemma4:26b", "gemma-4-12b", "gemma4:e4b"])
def test_gemma4_uses_its_native_system_turn(model):
    """Gemma 4 added a real system turn — folding would waste it."""
    messages = provider(model)._messages("SYSTEM", "USER")
    assert messages == [
        {"role": "system", "content": "SYSTEM"},
        {"role": "user", "content": "USER"},
    ]


@pytest.mark.parametrize("model", ["qwen3.5:9b", "llama3.1:70b", "mistral-small", "phi4-mini:3.8b"])
def test_other_families_keep_the_conventional_system_message(model):
    messages = provider(model)._messages("SYSTEM", "USER")
    assert messages[0] == {"role": "system", "content": "SYSTEM"}
    assert messages[1] == {"role": "user", "content": "USER"}


def test_model_name_matching_is_case_insensitive():
    assert provider("Gemma2:27B")._needs_folded_system() is True
    assert provider("Gemma4:31B")._needs_folded_system() is False


# --- the trained Translategemma translation template ---


async def capture_chat(monkeypatch):
    """Record the (system, user) pairs the provider would send."""
    calls: list[tuple[str, str]] = []

    async def rec(self, system, user, *, as_json=False):
        calls.append((system, user))
        return "hola"

    monkeypatch.setattr(OllamaProvider, "_chat", rec)
    return calls


def test_an_empty_system_sends_a_single_user_message():
    assert provider("translategemma:4b")._messages("", "ONLY") == [
        {"role": "user", "content": "ONLY"}
    ]


async def test_translategemma_translation_uses_the_trained_template(monkeypatch):
    """Model card shape: one user message, name+code languages, and two
    blank lines before the text to translate."""
    calls = await capture_chat(monkeypatch)
    await provider("translategemma:4b")._translate_text("Hola", "Spanish", "English")

    system, user = calls[0]
    assert system == ""  # the card wants no system turn at all
    assert user.startswith("You are a professional Spanish (es) to English (en) translator.")
    assert "Produce only the English translation" in user
    assert user.endswith("Please translate the following Spanish text into English:\n\n\nHola")


async def test_an_unknown_language_name_just_omits_the_code(monkeypatch):
    calls = await capture_chat(monkeypatch)
    await provider("translategemma:4b")._translate_text("Hola", "Esperanto", "English")
    assert "professional Esperanto to English (en) translator" in calls[0][1]


async def test_other_models_keep_the_generic_translate_system(monkeypatch):
    calls = await capture_chat(monkeypatch)
    await provider("qwen3:8b")._translate_text("Hola", "Spanish", "English")
    assert calls[0] == (TRANSLATE_SYSTEM.format(src="Spanish", tgt="English"), "Hola")


# --- a model that was never pulled ---


class FakePost:
    """Stands in for httpx.AsyncClient, answering one canned response."""

    def __init__(self, status: int, body: dict | None = None):
        self._status, self._body = status, body or {}

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def post(self, url, json=None):
        return FakeResponse(self._body, self._status, str(self._body))


async def test_a_missing_model_is_named_along_with_how_to_get_it(monkeypatch):
    """Ollama answers 404 for a model it has not pulled. Left as an
    HTTPStatusError this surfaces as a traceback and a bare 500."""
    monkeypatch.setattr(
        "app.translate.ollama.httpx.AsyncClient",
        lambda **kw: FakePost(404, {"error": "model 'gemma4:31b' not found"}),
    )
    with pytest.raises(ModelUnavailable) as e:
        await provider("gemma4:31b")._chat("system", "user")

    assert "gemma4:31b" in str(e.value)
    assert "ollama pull gemma4:31b" in str(e.value)
    assert "MIRABOOK_OLLAMA_MODEL" in str(e.value)


async def test_other_failures_are_still_raised_as_they_were(monkeypatch):
    monkeypatch.setattr(
        "app.translate.ollama.httpx.AsyncClient", lambda **kw: FakePost(500)
    )
    with pytest.raises(httpx.HTTPStatusError):
        await provider("gemma4:31b")._chat("system", "user")


# --- preflight ---
#
# A batch job must fail on its first second, with the fix, rather than
# producing one opaque error per item several hundred times over.


class FakeResponse:
    def __init__(self, payload=None, status=200, text=""):
        self._payload = payload or {}
        self.status_code = status
        self.text = text

    def json(self):
        return self._payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise httpx.HTTPStatusError("boom", request=None, response=self)


def fake_tags(monkeypatch, models, chat=None):
    """Stub Ollama's /api/tags, and optionally the chat probe."""

    async def installed(self):
        return models

    monkeypatch.setattr(OllamaProvider, "installed_models", installed)
    if chat is not None:
        monkeypatch.setattr(OllamaProvider, "_chat", chat)
    else:

        async def ok(self, system, user, *, as_json=False):
            return "OK"

        monkeypatch.setattr(OllamaProvider, "_chat", ok)


async def test_ensure_ready_passes_for_an_installed_model(monkeypatch):
    fake_tags(monkeypatch, ["gemma4:31b", "translategemma:4b"])
    await provider("gemma4:31b").ensure_ready()


async def test_ensure_ready_accepts_the_implicit_latest_tag(monkeypatch):
    fake_tags(monkeypatch, ["gemma4:latest"])
    await provider("gemma4").ensure_ready()


async def test_ensure_ready_names_the_missing_model_and_how_to_get_it(monkeypatch):
    fake_tags(monkeypatch, ["gemma2:27b", "qwen3.5:9b"])
    with pytest.raises(RuntimeError) as e:
        await provider("translategemma:4b").ensure_ready()
    message = str(e.value)
    assert "translategemma:4b" in message
    assert "ollama pull translategemma:4b" in message
    assert "gemma2:27b" in message  # what is actually there


async def test_ensure_ready_reports_the_servers_own_error_text(monkeypatch):
    """An HTTP status alone says nothing; the body is the actionable part."""

    async def failing(self, system, user, *, as_json=False):
        raise httpx.HTTPStatusError(
            "boom", request=None, response=FakeResponse(status=400, text="context length exceeded")
        )

    fake_tags(monkeypatch, ["gemma4:31b"], chat=failing)
    with pytest.raises(RuntimeError) as e:
        await provider("gemma4:31b").ensure_ready()
    assert "400" in str(e.value)
    assert "context length exceeded" in str(e.value)


async def test_ensure_ready_explains_an_unreachable_server(monkeypatch):
    async def unreachable(self):
        raise httpx.ConnectError("refused")

    monkeypatch.setattr(OllamaProvider, "installed_models", unreachable)
    with pytest.raises(RuntimeError) as e:
        await provider("gemma4:31b").ensure_ready()
    assert "ollama serve" in str(e.value)


async def test_ensure_ready_suggests_raising_the_timeout(monkeypatch):
    async def slow(self, system, user, *, as_json=False):
        raise httpx.ReadTimeout("too slow")

    fake_tags(monkeypatch, ["gemma4:31b"], chat=slow)
    with pytest.raises(RuntimeError) as e:
        await provider("gemma4:31b").ensure_ready()
    assert "MIRABOOK_OLLAMA_TIMEOUT" in str(e.value)


def test_concurrency_and_timeout_are_configurable():
    p = OllamaProvider("http://gpu-box:11434/", "gemma4:31b", concurrency=8, timeout=600)
    assert p.max_concurrency == 8
    assert p._timeout == 600
    assert p._host == "http://gpu-box:11434"  # trailing slash trimmed
