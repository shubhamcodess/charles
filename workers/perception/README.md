# Perception worker

A small local HTTP service that runs the models the TypeScript side cannot run itself: embeddings,
reranking, the interim decision model, Whisper transcription with optional diarization, Docling
document conversion, OCR and video keyframes. It is stateless and listens on `127.0.0.1:8765` by
default. Request and response shapes match `packages/inference/src/http.ts`.

```bash
cd workers/perception
python3 -m venv .venv
.venv/bin/pip install -e '.[models,test]'      # add ',apple' on Apple silicon for mlx-whisper, ',diarize' for pyannote
.venv/bin/kg-worker --mode real                # or --mode fake for tests without models
```

## Settings

| Variable | Meaning |
|---|---|
| `KG_WORKER_MODE` | `real` (default) or `fake` (deterministic, no models) |
| `KG_WORKER_HOST`, `KG_WORKER_PORT` | Bind address, default `127.0.0.1:8765` |
| `KG_WORKER_ALLOWED_ROOTS` | Folders the worker may read or write, separated by `:`. Defaults to `KG_DATA_DIR` or `~/.knowledge-layer`. Folder sources outside the data dir must be listed here. |
| `KG_DIARIZATION_MODEL_DIR` | Local pyannote pipeline folder; diarization is off without it |
| `KG_NLI_MODEL` | NLI cross-encoder for `verify` and the decision-candidate question (default `MoritzLaurer/DeBERTa-v3-large-mnli-fever-anli-ling-wanli`) |
| `KG_RERANK_BACKEND` | `auto` (default: MLX when `mlx-lm` is installed, else transformers) or `torch` |
| `KG_KEYFRAME_INTERVAL` | Seconds between sampled video frames on top of detected scene cuts (default 10); near-duplicates are dropped by hash |

The worker refuses any path outside the allowed roots with 403 and answers 501 when the current
backend cannot handle a format (for example PDFs in fake mode). Models load lazily on first use and
are read from the local Hugging Face cache; the worker never uploads anything.

## Tests

```bash
cd workers/perception && python3 -m pytest
```
