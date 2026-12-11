"""Deterministic stand-ins with the real response shapes, for tests and CI."""

import hashlib
import math
import re
from pathlib import Path
from typing import Any

from .base import Unsupported

_WORD = re.compile(r"[A-Za-z0-9]+")
_NEG = re.compile(r"\b(not|no|never|without|isn't|doesn't|removed|deprecated|no longer)\b", re.I)


def tokens(text: str) -> list[str]:
    out: list[str] = []
    for w in _WORD.findall(text):
        out.extend(p.lower() for p in re.findall(r"[A-Z]?[a-z0-9]+|[A-Z]+(?![a-z])", w) or [w])
    return out


def _bucket(token: str, dims: int) -> tuple[int, float]:
    h = hashlib.md5(token.encode()).digest()
    return int.from_bytes(h[:4], "little") % dims, 1.0 if h[4] & 1 == 0 else -1.0


def hashing_vector(text: str, dims: int) -> list[float]:
    v = [0.0] * dims
    toks = tokens(text)
    feats = toks + [f"{a}_{b}" for a, b in zip(toks, toks[1:])]
    for t in feats:
        i, s = _bucket(t, dims)
        v[i] += s
    n = math.sqrt(sum(x * x for x in v)) or 1.0
    return [x / n for x in v]


def _overlap(a: str, b: str) -> float:
    qa, qb = set(tokens(a)), set(tokens(b))
    return len(qa & qb) / len(qa) if qa else 0.0


def _sidecar(path: Path, exts: tuple[str, ...]) -> Path | None:
    for ext in exts:
        p = path.with_suffix(ext)
        if p.exists():
            return p
    return None


def _cue_time(t: str) -> float:
    parts = t.replace(",", ".").split(":")
    return sum(float(x) * 60**i for i, x in enumerate(reversed(parts)))


class FakeBackend:
    name = "fake"

    def embed(self, inputs, dimensions, purpose, model):
        out = []
        for i in inputs:
            text = i.get("text") or Path(i.get("imagePath") or i.get("audioPath") or "").name
            out.append(hashing_vector(text, dimensions))
        return out

    def rerank(self, query, documents, model):
        return [1 - math.exp(-3 * _overlap(query, d)) for d in documents]

    def yes_no(self, question, passages):
        return [min(1.0, _overlap(question, p) * 2) for p in passages]

    def choose(self, text, labels):
        raw = [0.1 + sum(1 for w in tokens(label) if w in set(tokens(text))) for label in labels]
        total = sum(raw)
        probs = {label: r / total for label, r in zip(labels, raw)}
        return max(probs, key=probs.get), probs

    def verify(self, claim, evidence):
        ov = _overlap(claim, evidence)
        verdict = "insufficient"
        if ov >= 0.5:
            verdict = "supported" if bool(_NEG.search(claim)) == bool(_NEG.search(evidence)) else "contradicted"
        probs = {"supported": 0.1, "contradicted": 0.1, "insufficient": 0.1}
        probs[verdict] = 0.8
        return verdict, probs

    def transcribe(self, path, language, diarize):
        side = _sidecar(path, (".vtt", ".srt"))
        if not side:
            return []
        pieces: list[dict[str, Any]] = []
        lines = side.read_text(encoding="utf-8").splitlines()
        for i, line in enumerate(lines):
            m = re.match(r"([\d:.,]+)\s*-->\s*([\d:.,]+)", line)
            if not m:
                continue
            text: list[str] = []
            for nxt in lines[i + 1 :]:
                if not nxt.strip():
                    break
                text.append(nxt.strip())
            speaker = None
            joined = " ".join(text)
            sm = re.match(r"<v ([^>]+)>(.*)", joined)
            if sm:
                speaker, joined = sm.group(1), sm.group(2)
            pieces.append({"start": _cue_time(m.group(1)), "end": _cue_time(m.group(2)), "text": joined.strip(), **({"speaker": speaker} if speaker else {})})
        return pieces

    def convert(self, path, figures_dir):
        if path.suffix.lower() not in (".txt", ".md"):
            raise Unsupported(f"the fake backend converts only .txt and .md, not {path.suffix}")
        text = path.read_text(encoding="utf-8")
        sections, heading, buf = [], [path.stem], []
        for line in text.splitlines():
            m = re.match(r"^(#+)\s+(.*)", line)
            if m:
                if "".join(buf).strip():
                    sections.append({"headingPath": list(heading), "text": "\n".join(buf).strip(), "kind": "text"})
                heading = heading[: len(m.group(1)) - 1] + [m.group(2).strip()] if len(m.group(1)) > 1 else [m.group(2).strip()]
                buf = []
            else:
                buf.append(line)
        if "".join(buf).strip():
            sections.append({"headingPath": list(heading), "text": "\n".join(buf).strip(), "kind": "text"})
        return {"title": path.stem, "markdown": text, "sections": sections, "figures": []}

    def ocr(self, path):
        side = _sidecar(path, (".txt",))
        return side.read_text(encoding="utf-8") if side else ""

    def keyframes(self, path, out_dir):
        return []

    def extract_audio(self, path, out_path):
        raise Unsupported("the fake backend does not extract audio")

    def status(self):
        return {"backend": self.name, "loaded": []}
