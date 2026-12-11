"""Real local models, each loaded on first use and kept while the worker runs.

Nothing here downloads at import time. Models are fetched by their libraries on first use (or read
from a local cache), so the worker starts fast and a missing optional library only disables the
endpoint that needs it. Everything runs on this machine: MPS (Apple GPU) when available, else CPU.
"""

from __future__ import annotations

import math
import os
import shutil
import subprocess
import threading
from pathlib import Path
from typing import Any

from .base import Unsupported

# EmbeddingGemma prompts (model card). Other sentence-transformers models ignore unknown prompt names.
_EMBED_PROMPTS = {
    "query": "task: search result | query: ",
    "code-query": "task: code retrieval | query: ",
    "document": "title: none | text: ",
}

_RERANK_PREFIX = (
    "<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. "
    'Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n'
)
_RERANK_SUFFIX = "<|im_end|>\n<|im_start|>assistant\n<think>\n\n</think>\n\n"
_RERANK_INSTRUCT = "Given a question about a software project, judge whether the passage helps answer it"


def _device() -> str:
    forced = os.environ.get("KG_WORKER_DEVICE")
    if forced:
        return forced
    try:
        import torch

        if torch.backends.mps.is_available():
            return "mps"
        if torch.cuda.is_available():
            return "cuda"
    except ImportError:
        pass
    return "cpu"


def _need(module: str, extra: str = "models"):
    try:
        return __import__(module, fromlist=["_"])
    except ImportError as e:
        raise Unsupported(f"{module} is not installed; pip install 'kg-perception-worker[{extra}]'") from e


class RealBackend:
    name = "real"

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._embedders: dict[tuple[str, int], Any] = {}
        self._rerankers: dict[str, Any] = {}
        self._whisper: Any = None
        self._converter: Any = None
        self._ocr: Any = None
        self.device = _device()

    # --- embeddings ---------------------------------------------------------------------------

    def _embedder(self, model: str, dims: int):
        key = (model, dims)
        with self._lock:
            if key not in self._embedders:
                st = _need("sentence_transformers")
                self._embedders[key] = st.SentenceTransformer(model, device=self.device, truncate_dim=dims)
            return self._embedders[key]

    def embed(self, inputs, dimensions, purpose, model):
        texts = []
        for i in inputs:
            if i.get("imagePath") or i.get("audioPath"):
                # Image and audio embeddings need a multimodal checkpoint; until one is configured the
                # pipeline embeds their captions and transcripts as text instead.
                raise Unsupported("image and audio embeddings need a multimodal embedding model (Phase 4)")
            texts.append(i.get("text") or "")
        m = self._embedder(model, dimensions)
        prompt = _EMBED_PROMPTS.get(purpose)
        kwargs: dict[str, Any] = {"normalize_embeddings": True, "batch_size": 32}
        if prompt and getattr(m, "prompts", None) is not None:
            kwargs["prompt"] = prompt
        vecs = m.encode(texts, **kwargs)
        return [[float(x) for x in v[:dimensions]] for v in vecs]

    # --- reranking ----------------------------------------------------------------------------

    def _reranker(self, model: str):
        with self._lock:
            if model not in self._rerankers:
                tf = _need("transformers")
                torch = _need("torch")
                tok = tf.AutoTokenizer.from_pretrained(model, padding_side="left")
                lm = tf.AutoModelForCausalLM.from_pretrained(model, torch_dtype=torch.float16 if self.device != "cpu" else torch.float32).to(self.device).eval()
                self._rerankers[model] = (tok, lm, tok.convert_tokens_to_ids("yes"), tok.convert_tokens_to_ids("no"))
            return self._rerankers[model]

    def rerank(self, query, documents, model):
        if not documents:
            return []
        torch = _need("torch")
        tok, lm, yes_id, no_id = self._reranker(model)
        scores: list[float] = []
        for start in range(0, len(documents), 8):
            batch = documents[start : start + 8]
            texts = [f"{_RERANK_PREFIX}<Instruct>: {_RERANK_INSTRUCT}\n<Query>: {query}\n<Document>: {d[:6000]}{_RERANK_SUFFIX}" for d in batch]
            enc = tok(texts, padding=True, truncation=True, max_length=4096, return_tensors="pt").to(self.device)
            with torch.no_grad():
                logits = lm(**enc).logits[:, -1, :]
            pair = torch.stack([logits[:, no_id], logits[:, yes_id]], dim=1).float()
            scores.extend(torch.softmax(pair, dim=1)[:, 1].tolist())
        return scores

    # --- decision models ----------------------------------------------------------------------
    # Interim until a trained Decision Maker classifier is configured (KG_DECISION_MODEL_DIR):
    # yes/no and verify use the reranker's calibrated relevance; choose uses embedding similarity.

    def _rerank_model(self) -> str:
        return os.environ.get("KG_RERANK_MODEL", "Qwen/Qwen3-Reranker-0.6B")

    def _embed_model(self) -> tuple[str, int]:
        return os.environ.get("KG_EMBED_MODEL", "google/embeddinggemma-2"), int(os.environ.get("KG_EMBED_DIMENSIONS", "768"))

    def yes_no(self, question, passages):
        return self.rerank(question, passages, self._rerank_model())

    def choose(self, text, labels):
        model, dims = self._embed_model()
        vecs = self.embed([{"text": text}] + [{"text": label.replace("-", " ")} for label in labels], dims, "query", model)
        q = vecs[0]
        sims = [sum(a * b for a, b in zip(q, v)) for v in vecs[1:]]
        exps = [math.exp(s * 10) for s in sims]
        total = sum(exps)
        probs = {label: e / total for label, e in zip(labels, exps)}
        return max(probs, key=probs.get), probs

    def verify(self, claim, evidence):
        model = self._rerank_model()
        support = self.rerank(f"Is this statement true: {claim}", [evidence], model)[0]
        contra = self.rerank(f"Is this statement false: {claim}", [evidence], model)[0]
        if max(support, contra) < 0.5:
            verdict = "insufficient"
        else:
            verdict = "supported" if support >= contra else "contradicted"
        rest = max(0.0, 1 - max(support, contra))
        return verdict, {"supported": support * (1 - rest), "contradicted": contra * (1 - rest), "insufficient": rest}

    # --- transcription ------------------------------------------------------------------------

    def transcribe(self, path, language, diarize):
        try:
            import mlx_whisper  # Apple Silicon

            model = os.environ.get("KG_WHISPER_MLX_MODEL", "mlx-community/whisper-large-v3-turbo")
            r = mlx_whisper.transcribe(str(path), path_or_hf_repo=model, language=language, word_timestamps=False)
            pieces = [{"start": float(s["start"]), "end": float(s["end"]), "text": s["text"].strip()} for s in r.get("segments", [])]
        except ImportError:
            fw = _need("faster_whisper")
            with self._lock:
                if self._whisper is None:
                    size = os.environ.get("KG_WHISPER_MODEL", "large-v3-turbo")
                    self._whisper = fw.WhisperModel(size, device="cuda" if self.device == "cuda" else "cpu", compute_type="int8")
            segs, _info = self._whisper.transcribe(str(path), language=language, vad_filter=True)
            pieces = [{"start": float(s.start), "end": float(s.end), "text": s.text.strip()} for s in segs]
        if diarize:
            pieces = self._diarize(path, pieces)
        return pieces

    def _diarize(self, path: Path, pieces: list[dict[str, Any]]) -> list[dict[str, Any]]:
        try:
            from pyannote.audio import Pipeline
        except ImportError:
            return pieces  # Speaker turns are optional; transcripts stay usable without them.
        local = os.environ.get("KG_DIARIZATION_MODEL_DIR")
        if not local:
            return pieces
        turns = Pipeline.from_pretrained(local)(str(path))
        spans = [(t.start, t.end, spk) for t, _, spk in turns.itertracks(yield_label=True)]
        for p in pieces:
            mid = (p["start"] + p["end"]) / 2
            for s, e, spk in spans:
                if s <= mid <= e:
                    p["speaker"] = spk
                    break
        return pieces

    # --- documents, OCR, video -----------------------------------------------------------------

    def convert(self, path, figures_dir):
        dc = _need("docling.document_converter")
        with self._lock:
            if self._converter is None:
                self._converter = dc.DocumentConverter()
        doc = self._converter.convert(str(path)).document
        markdown = doc.export_to_markdown()
        sections: list[dict[str, Any]] = []
        heading: list[str] = []
        buf: list[str] = []
        kind = "text"

        def flush():
            nonlocal buf, kind
            if "".join(buf).strip():
                sections.append({"headingPath": list(heading) or [path.stem], "text": "\n".join(buf).strip(), "kind": kind})
            buf, kind = [], "text"

        in_code = False
        for line in markdown.splitlines():
            if line.startswith("```"):
                in_code = not in_code
                if in_code:
                    flush()
                    kind = "code"
                buf.append(line)
                if not in_code:
                    flush()
                continue
            if not in_code and line.startswith("#"):
                flush()
                level = len(line) - len(line.lstrip("#"))
                heading = heading[: max(0, level - 1)] + [line.lstrip("#").strip()]
                continue
            if not in_code and line.startswith("|") and kind != "table":
                flush()
                kind = "table"
            elif not in_code and kind == "table" and not line.startswith("|"):
                flush()
            buf.append(line)
        flush()
        figures = []
        figures_dir.mkdir(parents=True, exist_ok=True)
        for n, pic in enumerate(getattr(doc, "pictures", []) or []):
            try:
                img = pic.get_image(doc)
            except Exception:
                img = None
            if img is None:
                continue
            out = figures_dir / f"figure-{n + 1}.png"
            img.save(out)
            caption = pic.caption_text(doc) if hasattr(pic, "caption_text") else None
            page = pic.prov[0].page_no if getattr(pic, "prov", None) else None
            figures.append({"imagePath": str(out), **({"caption": caption} if caption else {}), **({"page": page} if page else {})})
        return {"title": path.stem, "markdown": markdown, "sections": sections, "figures": figures}

    def ocr(self, path):
        mod = _need("rapidocr_onnxruntime")
        with self._lock:
            if self._ocr is None:
                self._ocr = mod.RapidOCR()
        result, _ = self._ocr(str(path))
        return "\n".join(r[1] for r in (result or []))

    def keyframes(self, path, out_dir):
        sd = _need("scenedetect")
        out_dir.mkdir(parents=True, exist_ok=True)
        scenes = sd.detect(str(path), sd.ContentDetector(threshold=27.0))
        frames = []
        for n, (start, end) in enumerate(scenes or []):
            t = (start.get_seconds() + end.get_seconds()) / 2
            out = out_dir / f"frame-{n + 1:04d}.jpg"
            _ffmpeg(["-ss", f"{t:.2f}", "-i", str(path), "-frames:v", "1", "-q:v", "3", str(out)])
            frames.append({"time": t, "imagePath": str(out), "phash": _dhash(out)})
        return frames

    def extract_audio(self, path, out_path):
        out_path.parent.mkdir(parents=True, exist_ok=True)
        _ffmpeg(["-i", str(path), "-vn", "-ac", "1", "-ar", "16000", str(out_path)])
        return out_path

    def status(self):
        return {
            "backend": self.name,
            "device": self.device,
            "loaded": [f"embed:{m}@{d}" for m, d in self._embedders] + [f"rerank:{m}" for m in self._rerankers] + (["whisper"] if self._whisper else []) + (["docling"] if self._converter else []),
        }


def _dhash(image: Path) -> str:
    """64-bit difference hash, hex. Near-identical slides get near-identical hashes."""
    cv2 = _need("cv2")
    img = cv2.imread(str(image), cv2.IMREAD_GRAYSCALE)
    if img is None:
        return "0" * 16
    small = cv2.resize(img, (9, 8), interpolation=cv2.INTER_AREA)
    bits = 0
    for row in range(8):
        for col in range(8):
            bits = (bits << 1) | int(small[row, col] > small[row, col + 1])
    return f"{bits:016x}"


def _ffmpeg(args: list[str]) -> None:
    exe = shutil.which("ffmpeg")
    if not exe:
        raise Unsupported("ffmpeg is not installed (brew install ffmpeg)")
    subprocess.run([exe, "-y", "-loglevel", "error", *args], check=True, timeout=3600)
