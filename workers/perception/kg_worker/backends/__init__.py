from .base import Backend, Unsupported

__all__ = ["Backend", "Unsupported", "load_backend"]


def load_backend(mode: str) -> Backend:
    if mode == "fake":
        from .fake import FakeBackend

        return FakeBackend()
    if mode == "real":
        from .real import RealBackend

        return RealBackend()
    raise ValueError(f"unknown worker mode {mode!r}; use real or fake")
