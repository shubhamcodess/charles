from pathlib import Path

import pytest

from kg_worker.backends import real
from kg_worker.backends.real import RealBackend


class Stubbed(RealBackend):
    """Real routing with the models replaced, so no weights are needed."""

    def __init__(self):
        super().__init__()
        self.reranked: list[str] = []
        self.nli_pairs: list[tuple[str, str]] = []

    def rerank(self, query, documents, model):
        self.reranked.extend(documents)
        return [0.25 for _ in documents]

    def nli(self, premises, hypotheses):
        self.nli_pairs.extend(zip(premises, hypotheses))
        return [{"entailment": 0.9 if "decided" in h else 0.1, "neutral": 0.05, "contradiction": 0.05} for h in hypotheses]


def test_yes_no_questions_use_the_reranker():
    be = Stubbed()
    assert be.yes_no("Does this passage help answer the question: why?", ["a"]) == [0.25]
    assert be.reranked == ["a"] and not be.nli_pairs


def test_verify_maps_entailment_to_the_three_verdicts():
    be = Stubbed()
    be.nli = lambda p, h: [{"entailment": 0.02, "neutral": 0.08, "contradiction": 0.9}]
    verdict, probs = be.verify("send retries twice", "for attempt in range(4): ...")
    assert verdict == "contradicted" and probs["contradicted"] == 0.9


def test_rerank_prefix_and_document_tokens_join_exactly():
    tf = pytest.importorskip("transformers")
    try:
        tok = tf.AutoTokenizer.from_pretrained("Qwen/Qwen3-Reranker-0.6B", local_files_only=True)
    except OSError:
        pytest.skip("reranker tokenizer not in the local cache")
    doc = "Declined payments are retried three times with backoff."
    head = f"{real._RERANK_PREFIX}<Instruct>: {real._RERANK_INSTRUCT}\n<Query>: how are payments retried\n<Document>:"
    whole = tok.encode(f"{head} {doc}{real._RERANK_SUFFIX}")
    assert tok.encode(head) + tok.encode(f" {doc}{real._RERANK_SUFFIX}", add_special_tokens=False) == whole


class _TextModel:
    prompts = None

    def __init__(self):
        self.seen: list[str] = []

    def encode(self, texts, **kwargs):
        self.seen.extend(texts)
        return [[1.0, 0.0] for _ in texts]


def test_pictures_with_text_are_embedded_by_their_text():
    be = RealBackend()
    m = _TextModel()
    be._embedder = lambda model, dims: m
    vecs = be.embed([{"text": "Event flow for LedgerService", "imagePath": "/data/blobs/x.png"}, {"text": "plain"}], 2, "document", "any")
    assert len(vecs) == 2 and m.seen == ["Event flow for LedgerService", "plain"]


def test_a_picture_without_text_needs_a_multimodal_model():
    be = RealBackend()
    be._embedder = lambda model, dims: _TextModel()
    with pytest.raises(real.Unsupported):
        be.embed([{"text": "", "imagePath": "/data/blobs/x.png"}], 2, "document", "any")


def test_keyframes_sample_videos_with_no_detected_cut(tmp_path):
    pytest.importorskip("scenedetect")
    pytest.importorskip("cv2")
    import shutil
    import subprocess

    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg not installed")
    video = tmp_path / "still.mp4"
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=white:s=320x240:d=25", "-pix_fmt", "yuv420p", str(video)], check=True)
    frames = RealBackend().keyframes(video, tmp_path / "frames")
    assert [round(f["time"]) for f in frames] == [5, 15]
    assert all(Path(f["imagePath"]).exists() for f in frames)
