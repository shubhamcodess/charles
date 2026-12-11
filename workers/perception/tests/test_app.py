from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from kg_worker.app import create_app
from kg_worker.backends.fake import FakeBackend
from kg_worker.paths import PathNotAllowed, checked


@pytest.fixture()
def root(tmp_path: Path) -> Path:
    return tmp_path


@pytest.fixture()
def client(root: Path) -> TestClient:
    return TestClient(create_app(FakeBackend(), roots=[root]))


def test_health(client):
    r = client.get("/health")
    assert r.status_code == 200 and r.json()["backend"] == "fake"


def test_embed_shapes_and_normalisation(client):
    r = client.post("/embed", json={"model": "m", "dimensions": 64, "purpose": "query", "inputs": [{"text": "OrderService placeOrder"}, {"text": "refund approvals"}]})
    v = r.json()["vectors"]
    assert len(v) == 2 and len(v[0]) == 64
    assert abs(sum(x * x for x in v[0]) - 1) < 1e-6
    assert v[0] != v[1]


def test_rerank_and_decisions(client):
    s = client.post("/rerank", json={"model": "m", "query": "refund approver", "documents": ["Refunds need a second approver", "Office wifi"]}).json()["scores"]
    assert s[0] > s[1]
    p = client.post("/decide/yes-no", json={"question": "who approves refunds", "passages": ["refunds approves", "wifi"]}).json()["probabilities"]
    assert p[0] > p[1]
    c = client.post("/decide/choose", json={"text": "why was this changed", "labels": ["how-it-works", "why-history"]}).json()
    assert c["label"] == "why-history"
    v = client.post("/decide/verify", json={"claim": "the service retries three times", "evidence": "the service no longer retries three times"}).json()
    assert v["verdict"] == "contradicted"


def test_paths_are_confined(client, root: Path, tmp_path_factory):
    outside = tmp_path_factory.mktemp("outside") / "secret.md"
    outside.write_text("# x\n")
    r = client.post("/convert", json={"path": str(outside), "figures_dir": str(root / "fig")})
    assert r.status_code == 403
    with pytest.raises(PathNotAllowed):
        checked(str(root / ".." / "elsewhere"), [root])


def test_convert_transcribe_ocr(client, root: Path):
    md = root / "spec.md"
    md.write_text("# Spec\n\nIntro.\n\n## Retries\n\nThree retries with backoff.\n")
    doc = client.post("/convert", json={"path": str(md), "figures_dir": str(root / "fig")}).json()
    assert [s["headingPath"] for s in doc["sections"]] == [["Spec"], ["Spec", "Retries"]]
    (root / "talk.vtt").write_text("WEBVTT\n\n00:00:01.000 --> 00:00:03.500\n<v Ana>We decided to use the outbox.\n")
    (root / "talk.mp4").write_bytes(b"")
    pieces = client.post("/transcribe", json={"path": str(root / "talk.mp4"), "diarize": True}).json()["pieces"]
    assert pieces == [{"start": 1.0, "end": 3.5, "text": "We decided to use the outbox.", "speaker": "Ana"}]
    (root / "diagram.png").write_bytes(b"")
    (root / "diagram.txt").write_text("OrderService -> InventoryClient")
    assert "InventoryClient" in client.post("/ocr", json={"path": str(root / "diagram.png")}).json()["text"]


def test_unsupported_is_501(client, root: Path):
    pdf = root / "a.pdf"
    pdf.write_bytes(b"%PDF")
    assert client.post("/convert", json={"path": str(pdf), "figures_dir": str(root)}).status_code == 501


def test_validation(client):
    assert client.post("/embed", json={"model": "m", "dimensions": 8, "inputs": []}).status_code == 422
