"""The files of a turn: validated, bounded, and split into what the CLI takes natively and what becomes text."""

import base64
import binascii
from xml.sax.saxutils import quoteattr

import chat_extract
from chat_engines import Document, Image
from images import ALLOWED_IMAGE_TYPES, sniff_image_type

MAX_FILES = 10
MAX_BYTES = 32 * 1024 * 1024
MAX_TEXT_CHARS = 400_000
TEXT_TYPES = ("application/json", "application/xml")


class AttachmentError(ValueError):
    pass


def decode(items: list) -> tuple[list[Image], list[Document]]:
    """`items` have kind, name, media_type and data (base64). Both lists of a fresh start count together."""
    if len(items) > MAX_FILES:
        raise AttachmentError("too_many_files")
    images, documents, total = [], [], 0
    for item in items:
        if (len(item.data) * 3) // 4 > MAX_BYTES - total + 2:
            raise AttachmentError("files_too_large")
        try:
            raw = base64.b64decode(item.data, validate=True)
        except (binascii.Error, ValueError):
            raise AttachmentError("invalid_file") from None
        total += len(raw)
        if total > MAX_BYTES:
            raise AttachmentError("files_too_large")
        name = "".join(ch for ch in item.name if ch.isprintable())[:200] or "file"
        media_type = item.media_type.split(";", 1)[0].strip().lower()
        if item.kind == "image":
            if media_type not in ALLOWED_IMAGE_TYPES or sniff_image_type(raw) != media_type:
                raise AttachmentError("unsupported_file")
            images.append(Image(name, media_type, raw))
        else:
            if media_type == "application/pdf":
                if not raw.startswith(b"%PDF-"):
                    raise AttachmentError("unsupported_file")
            elif media_type.startswith("text/") or media_type in TEXT_TYPES:
                if b"\0" in raw:
                    raise AttachmentError("unsupported_file")
            else:
                raise AttachmentError("unsupported_file")
            documents.append(Document(name, media_type, raw))
    return images, documents


def as_text(documents: list[Document]) -> str:
    """The documents for an engine that only reads text. Extraction runs in a limited child."""
    parts, room = [], MAX_TEXT_CHARS
    for document in documents:
        cut = False
        if document.media_type == "application/pdf":
            try:
                read = chat_extract.extract("pdf", document.data)
            except chat_extract.ExtractError:
                raise AttachmentError("unreadable_document") from None
            text, cut = read["text"], read["truncated"]
        else:
            text = document.data.decode("utf-8", "replace")
        cut = cut or len(text) > room
        text = text[:room]
        room -= len(text)
        note = "\n[cut off here]" if cut else ""
        parts.append(f"<document name={quoteattr(document.name)}>\n{text}{note}\n</document>")
    return "\n\n".join(parts)
