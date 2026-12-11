from typing import Literal

from pydantic import BaseModel, Field


class EmbedInput(BaseModel):
    text: str | None = None
    imagePath: str | None = None
    audioPath: str | None = None


class EmbedRequest(BaseModel):
    model: str
    dimensions: int = Field(ge=32, le=4096)
    purpose: Literal["document", "query", "code-query"] = "document"
    inputs: list[EmbedInput] = Field(max_length=256)


class RerankRequest(BaseModel):
    model: str
    query: str
    documents: list[str] = Field(max_length=512)


class YesNoRequest(BaseModel):
    question: str
    passages: list[str] = Field(max_length=512)


class ChooseRequest(BaseModel):
    text: str
    labels: list[str] = Field(min_length=1, max_length=64)


class VerifyRequest(BaseModel):
    claim: str
    evidence: str


class TranscribeRequest(BaseModel):
    path: str
    model: str | None = None
    language: str | None = None
    diarize: bool = True


class ConvertRequest(BaseModel):
    path: str
    figures_dir: str


class PathRequest(BaseModel):
    path: str


class KeyframesRequest(BaseModel):
    path: str
    out_dir: str


class ExtractAudioRequest(BaseModel):
    path: str
    out_path: str
