"""HTTP surface of the perception worker. Request and response shapes match packages/inference/src/http.ts."""

from __future__ import annotations

import os
from pathlib import Path
from typing import Callable

from fastapi import FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool

from . import __version__
from .backends import Backend, Unsupported, load_backend
from .paths import PathNotAllowed, checked
from .schemas import (
    ChooseRequest,
    ConvertRequest,
    EmbedRequest,
    ExtractAudioRequest,
    KeyframesRequest,
    PathRequest,
    RerankRequest,
    TranscribeRequest,
    VerifyRequest,
    YesNoRequest,
)


def create_app(backend: Backend | None = None, roots: list[Path] | None = None) -> FastAPI:
    be = backend or load_backend(os.environ.get("KG_WORKER_MODE", "real"))
    app = FastAPI(title="perception worker", version=__version__)

    def path(p: str) -> Path:
        try:
            return checked(p, roots)
        except PathNotAllowed as e:
            raise HTTPException(status_code=403, detail=str(e)) from e

    async def call(fn: Callable, *args):
        try:
            return await run_in_threadpool(fn, *args)
        except Unsupported as e:
            raise HTTPException(status_code=501, detail=str(e)) from e
        except FileNotFoundError as e:
            raise HTTPException(status_code=404, detail=f"file not found: {e.filename}") from e

    @app.get("/health")
    async def health():
        return {"ok": True, "version": __version__, **be.status()}

    @app.post("/embed")
    async def embed(r: EmbedRequest):
        inputs = []
        for i in r.inputs:
            d = i.model_dump(exclude_none=True)
            for k in ("imagePath", "audioPath"):
                if k in d:
                    d[k] = str(path(d[k]))
            inputs.append(d)
        vectors = await call(be.embed, inputs, r.dimensions, r.purpose, r.model)
        return {"vectors": vectors}

    @app.post("/rerank")
    async def rerank(r: RerankRequest):
        return {"scores": await call(be.rerank, r.query, r.documents, r.model)}

    @app.post("/decide/yes-no")
    async def yes_no(r: YesNoRequest):
        return {"probabilities": await call(be.yes_no, r.question, r.passages)}

    @app.post("/decide/choose")
    async def choose(r: ChooseRequest):
        label, probs = await call(be.choose, r.text, r.labels)
        return {"label": label, "probabilities": probs}

    @app.post("/decide/verify")
    async def verify(r: VerifyRequest):
        verdict, probs = await call(be.verify, r.claim, r.evidence)
        return {"verdict": verdict, "probabilities": probs}

    @app.post("/transcribe")
    async def transcribe(r: TranscribeRequest):
        return {"pieces": await call(be.transcribe, path(r.path), r.language, r.diarize)}

    @app.post("/convert")
    async def convert(r: ConvertRequest):
        return await call(be.convert, path(r.path), path(r.figures_dir))

    @app.post("/ocr")
    async def ocr(r: PathRequest):
        return {"text": await call(be.ocr, path(r.path))}

    @app.post("/keyframes")
    async def keyframes(r: KeyframesRequest):
        return {"keyframes": await call(be.keyframes, path(r.path), path(r.out_dir))}

    @app.post("/extract-audio")
    async def extract_audio(r: ExtractAudioRequest):
        out = await call(be.extract_audio, path(r.path), path(r.out_path))
        return {"path": str(out)}

    return app
