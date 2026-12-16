import base64

import pytest

from toonforge_workers.imagegen import ImageRequest, ProviderNotConfigured
from toonforge_workers.imagegen.openai_provider import ContentRefused, OpenAIProvider, ProviderError

PNG = b"\x89PNG\r\n\x1a\nfake"


class FakeTransport:
    def __init__(self, status=200, payload=None):
        self.status = status
        self.payload = payload
        self.calls = []

    def __call__(self, url, body, headers):
        self.calls.append((url, body, headers))
        payload = self.payload or {"data": [{"b64_json": base64.b64encode(PNG).decode()} for _ in range(body["n"])]}
        return self.status, payload


@pytest.fixture(autouse=True)
def key(monkeypatch):
    monkeypatch.setenv("OPENAI_API_KEY", "sk-test")
    monkeypatch.delenv("OPENAI_IMAGE_MODEL", raising=False)


def test_new_design_uses_generations():
    t = FakeTransport()
    images = OpenAIProvider(t).generate(ImageRequest(prompt="a dad", n=4, safety_id="ws-1"))
    url, body, headers = t.calls[0]
    assert url.endswith("/images/generations")
    assert body["model"] == "gpt-image-2" and body["n"] == 4 and body["size"] == "1024x1024"
    assert body["output_format"] == "png" and "images" not in body
    assert body["safety_identifier"] != "ws-1"  # hashed, never the raw id
    assert headers["Authorization"] == "Bearer sk-test"
    assert images == [PNG] * 4


def test_refinement_uses_edits_with_reference():
    t = FakeTransport()
    OpenAIProvider(t).generate(ImageRequest(prompt="bigger nose", n=4, reference_png=PNG))
    url, body, _ = t.calls[0]
    assert url.endswith("/images/edits")
    assert body["images"][0]["image_url"].startswith("data:image/png;base64,")


def test_errors_are_classified():
    with pytest.raises(ProviderError) as e:
        OpenAIProvider(FakeTransport(429, {"error": {"message": "rate limited"}})).generate(ImageRequest(prompt="x", n=1))
    assert e.value.retryable
    with pytest.raises(ProviderError) as e:
        OpenAIProvider(FakeTransport(400, {"error": {"message": "bad size"}})).generate(ImageRequest(prompt="x", n=1))
    assert not e.value.retryable
    with pytest.raises(ContentRefused):
        OpenAIProvider(FakeTransport(400, {"error": {"code": "moderation_blocked", "message": "blocked"}})).generate(ImageRequest(prompt="x", n=1))


def test_missing_key(monkeypatch):
    monkeypatch.delenv("OPENAI_API_KEY")
    with pytest.raises(ProviderNotConfigured):
        OpenAIProvider(FakeTransport())
