"""The worker reads and writes only under allowed roots, so a caller cannot point it at any file."""

import os
from pathlib import Path


class PathNotAllowed(Exception):
    pass


def allowed_roots() -> list[Path]:
    raw = os.environ.get("KG_WORKER_ALLOWED_ROOTS") or os.environ.get("KG_DATA_DIR") or str(Path.home() / ".knowledge-layer")
    return [Path(p).expanduser().resolve() for p in raw.split(os.pathsep) if p.strip()]


def checked(path: str, roots: list[Path] | None = None) -> Path:
    p = Path(path).expanduser().resolve()
    for root in roots if roots is not None else allowed_roots():
        if p == root or root in p.parents:
            return p
    raise PathNotAllowed(f"{path} is outside the allowed roots")
