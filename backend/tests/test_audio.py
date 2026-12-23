"""Audiobook endpoints: speech synthesis, the disk cache, and batch
generation for offline downloads. Piper is stubbed — no model, no network."""

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.api import routes
from app.config import get_settings
from app.models import Block, BlockType, BookMeta
from tests.test_routes import seed_book

STUB_MP3 = b"ID3\x03stub-audio"


@pytest.fixture
def tts(monkeypatch) -> list[str]:
    """Stub app.tts.synthesize as seen from routes; records what was asked."""
    calls: list[str] = []

    def fake(text: str) -> bytes:
        calls.append(text)
        return STUB_MP3

    monkeypatch.setattr(routes, "synthesize", fake)
    return calls


def test_paragraph_is_synthesized_and_served(client: TestClient, tts):
    seed_book(client)
    r = client.get("/api/books/bk1/audio/p1-b1")
    assert r.status_code == 200
    assert r.content == STUB_MP3
    assert r.headers["content-type"] == "audio/mpeg"
    assert tts == ["En un lugar"]


def test_image_unknown_block_and_book_are_404(client: TestClient, tts):
    seed_book(client)
    assert client.get("/api/books/bk1/audio/p1-b2").status_code == 404  # image
    assert client.get("/api/books/bk1/audio/nope").status_code == 404  # missing block
    assert client.get("/api/books/nobook/audio/p1-b1").status_code == 404
    assert client.post("/api/books/nobook/audio", json={"pages": [1]}).status_code == 404
    assert tts == []


def test_empty_text_block_is_404(client: TestClient, tts):
    client.app.state.store.save_book(
        BookMeta(
            id="bk2", title="Vacío", source_lang="Spanish", target_lang="English", page_count=1
        ),
        [Block(id="e1", page=1, order=0, type=BlockType.paragraph, text="   ", size=11.0)],
    )
    assert client.get("/api/books/bk2/audio/e1").status_code == 404
    assert tts == []


def test_second_request_is_served_from_disk_cache(client: TestClient, tts):
    seed_book(client)
    for _ in range(2):
        assert client.get("/api/books/bk1/audio/p1-b1").status_code == 200
    assert tts == ["En un lugar"]  # synthesized exactly once


def test_batch_covers_readable_blocks_of_the_pages(client: TestClient, tts):
    seed_book(client)
    r = client.post("/api/books/bk1/audio", json={"pages": [1, 2]})
    assert r.status_code == 200
    items = r.json()
    assert [i["id"] for i in items] == ["p1-b0", "p1-b1", "p1-b3", "p2-b4"]  # image skipped
    assert items[0]["url"] == "/api/books/bk1/audio/p1-b0"
    assert tts == ["Capítulo I", "En un lugar", "— 42 —", "de la Mancha"]


def test_stale_sibling_files_are_pruned(client: TestClient, tts):
    seed_book(client)
    audio_dir = Path(get_settings().data_dir) / "audio" / "bk1"
    audio_dir.mkdir(parents=True)
    stale = audio_dir / "p1-b1--0000000000000000.mp3"
    stale.write_bytes(b"old voice, old text")
    assert client.get("/api/books/bk1/audio/p1-b1").status_code == 200
    assert not stale.exists()
    assert [p.name for p in audio_dir.iterdir()] != ["p1-b1--0000000000000000.mp3"]