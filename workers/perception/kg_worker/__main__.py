import argparse
import os


def main() -> None:
    p = argparse.ArgumentParser(description="Local perception worker")
    p.add_argument("--host", default=os.environ.get("KG_WORKER_HOST", "127.0.0.1"))
    p.add_argument("--port", type=int, default=int(os.environ.get("KG_WORKER_PORT", "8765")))
    p.add_argument("--mode", default=os.environ.get("KG_WORKER_MODE", "real"), choices=["real", "fake"])
    a = p.parse_args()
    os.environ["KG_WORKER_MODE"] = a.mode
    import uvicorn

    from .app import create_app

    # One process, one worker: models are large and the TypeScript governor serialises heavy jobs.
    uvicorn.run(create_app(), host=a.host, port=a.port, workers=1, log_level="info")


if __name__ == "__main__":
    main()
