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

_NLI_MODEL = "MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli"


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
        self._nli: Any = None
        self._mlx_rerankers: dict[str, Any] = {}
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
            text = i.get("text") or ""
            # This path loads a text checkpoint: a picture or recording sent along with its text
            # (caption, OCR, transcript) is embedded by that text, as the pipeline expects.
            if not text.strip() and (i.get("imagePath") or i.get("audioPath")):
                raise Unsupported("embedding a picture or recording without text needs a multimodal embedding model")
            texts.append(text)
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
                lm = tf.AutoModelForCausalLM.from_pretrained(model, dtype=torch.float16 if self.device != "cpu" else torch.float32).to(self.device).eval()
                yes_id, no_id = tok.convert_tokens_to_ids("yes"), tok.convert_tokens_to_ids("no")
                # Only the "no" and "yes" rows of the output head are ever read.
                head = lm.lm_head.weight[[no_id, yes_id]].detach()
                self._rerankers[model] = (tok, lm, head)
            return self._rerankers[model]

    def _mlx_reranker(self, model: str):
        """The same checkpoint through MLX, when installed (Apple silicon). None when unavailable."""
        if os.environ.get("KG_RERANK_BACKEND", "auto") == "torch":
            return None
        with self._lock:
            if model not in self._mlx_rerankers:
                try:
                    import mlx.core as mx
                    from mlx_lm import load
                except ImportError:
                    self._mlx_rerankers[model] = None
                else:
                    lm, tok = load(model)
                    ids = mx.array([tok.convert_tokens_to_ids("no"), tok.convert_tokens_to_ids("yes")])
                    weights = lm.lm_head.weight if hasattr(lm, "lm_head") else lm.model.embed_tokens.weight
                    self._mlx_rerankers[model] = (lm, tok, weights[ids])
            return self._mlx_rerankers[model]

    def _rerank_mlx(self, loaded, query: str, documents: list[str]) -> list[float]:
        import mlx.core as mx
        from mlx_lm.models.cache import make_prompt_cache

        lm, tok, head = loaded
        # The instruction and query are the same for every document: run them once and reuse their
        # attention cache. The cut sits before the space that starts the document, so the tokens are
        # exactly those of the whole prompt.
        prefix = tok.encode(f"{_RERANK_PREFIX}<Instruct>: {_RERANK_INSTRUCT}\n<Query>: {query}\n<Document>:")
        rest = [tok.encode(f" {d[:6000]}{_RERANK_SUFFIX}", add_special_tokens=False) for d in documents]
        base = make_prompt_cache(lm)
        lm.model(mx.array([prefix]), cache=base)
        shared = [(c.keys[..., : c.offset, :], c.values[..., : c.offset, :]) for c in base]
        order = sorted(range(len(rest)), key=lambda i: len(rest[i]))
        scores = [0.0] * len(rest)
        for start in range(0, len(order), 8):
            idx = order[start : start + 8]
            width = max(len(rest[i]) for i in idx)
            cache = make_prompt_cache(lm)
            for c, (k, v) in zip(cache, shared):
                c.keys, c.values, c.offset = mx.repeat(k, len(idx), axis=0), mx.repeat(v, len(idx), axis=0), k.shape[2]
            # Right padding needs no mask: under causal attention real tokens never see the pads after them.
            hidden = lm.model(mx.array([rest[i] + [0] * (width - len(rest[i])) for i in idx]), cache=cache)
            last = hidden[mx.arange(len(idx)), mx.array([len(rest[i]) - 1 for i in idx])]
            p = mx.softmax((last @ head.T).astype(mx.float32), axis=-1)[:, 1]
            for i, s in zip(idx, p.tolist()):
                scores[i] = s
        return scores

    def rerank(self, query, documents, model):
        if not documents:
            return []
        loaded = self._mlx_reranker(model)
        if loaded:
            return self._rerank_mlx(loaded, query, documents)
        torch = _need("torch")
        tok, lm, head = self._reranker(model)
        texts = [f"{_RERANK_PREFIX}<Instruct>: {_RERANK_INSTRUCT}\n<Query>: {query}\n<Document>: {d[:6000]}{_RERANK_SUFFIX}" for d in documents]
        # Similar lengths in a batch keep padding (wasted compute) small.
        order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
        scores = [0.0] * len(texts)
        for start in range(0, len(order), 8):
            idx = order[start : start + 8]
            enc = tok([texts[i] for i in idx], padding=True, truncation=True, max_length=4096, return_tensors="pt").to(self.device)
            with torch.inference_mode():
                last = lm.model(**enc).last_hidden_state[:, -1, :]
                pair = (last @ head.T).float()
            for i, p in zip(idx, torch.softmax(pair, dim=1)[:, 1].tolist()):
                scores[i] = p
        return scores

    # --- decision models ----------------------------------------------------------------------
    # verify uses an NLI cross-encoder (D-077); yes/no (the relevance gate) uses the reranker; choose
    # uses embedding similarity.

    def _rerank_model(self) -> str:
        return os.environ.get("KG_RERANK_MODEL", "Qwen/Qwen3-Reranker-0.6B")

    def _embed_model(self) -> tuple[str, int]:
        return os.environ.get("KG_EMBED_MODEL", "google/embeddinggemma-2"), int(os.environ.get("KG_EMBED_DIMENSIONS", "768"))

    def _nli_model(self):
        with self._lock:
            if self._nli is None:
                tf = _need("transformers")
                name = os.environ.get("KG_NLI_MODEL", _NLI_MODEL)
                tok = tf.AutoTokenizer.from_pretrained(name)
                model = tf.AutoModelForSequenceClassification.from_pretrained(name).to(self.device).eval()
                labels = {v.lower(): k for k, v in model.config.id2label.items()}
                self._nli = (tok, model, labels["entailment"], labels["neutral"], labels["contradiction"])
            return self._nli

    def nli(self, premises: list[str], hypotheses: list[str]) -> list[dict[str, float]]:
        """Entailment, neutral and contradiction probabilities for each premise/hypothesis pair."""
        torch = _need("torch")
        tok, model, ent, neu, con = self._nli_model()
        out: list[dict[str, float]] = []
        for start in range(0, len(premises), 16):
            enc = tok(premises[start : start + 16], hypotheses[start : start + 16], padding=True, truncation="only_first", max_length=512, return_tensors="pt").to(self.device)
            with torch.inference_mode():
                p = torch.softmax(model(**enc).logits.float(), dim=-1).cpu()
            out.extend({"entailment": float(r[ent]), "neutral": float(r[neu]), "contradiction": float(r[con])} for r in p)
        return out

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
        # A relevance reranker scores "true" and "false" the same; entailment is the right question.
        r = self.nli([evidence], [claim])[0]
        probs = {"supported": r["entailment"], "contradicted": r["contradiction"], "insufficient": r["neutral"]}
        return max(probs, key=probs.get), probs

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
        times = {round((start.get_seconds() + end.get_seconds()) / 2, 2) for start, end in scenes or []}
        # Slides on the same background change too little for the scene detector (no cut is found and
        # it returns nothing), so also sample at a fixed interval; near-duplicates are dropped by hash.
        duration = sd.open_video(str(path)).duration.get_seconds()
        step = float(os.environ.get("KG_KEYFRAME_INTERVAL", "10"))
        times.update(round(t, 2) for t in _frange(min(step / 2, duration / 2), duration, step))
        frames = []
        for n, t in enumerate(sorted(times)):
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
            "loaded": [f"embed:{m}@{d}" for m, d in self._embedders] + [f"rerank:{m}" for m in self._rerankers] + (["whisper"] if self._whisper else []) + (["docling"] if self._converter else []) + (["nli"] if self._nli else []) + [f"rerank-mlx:{m}" for m, v in self._mlx_rerankers.items() if v],
        }


def _frange(start: float, stop: float, step: float):
    t = start
    while t < stop:
        yield t
        t += step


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
