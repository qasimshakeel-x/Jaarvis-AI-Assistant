"""Real Word and PowerPoint files, without needing Microsoft Office.

``docx`` and ``pptx`` are optional imports so the bridge still starts on a
machine where they were never installed; the tools then explain the one-line
fix instead of taking the assistant down.

Content understood by both writers::

    # Heading            -> heading
    - bullet             -> bullet
    | a | b |            -> table row (a |---| separator line is ignored)
    ![alt](C:\\img.png)  -> embedded picture
    ---                  -> next slide (PowerPoint only)
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

INSTALL_HINT = "Run: pip install -r backend/requirements.txt"

IMAGE_RE = re.compile(r"^!\[([^\]]*)\]\(([^)]+)\)$")
SEPARATOR_CELL = re.compile(r"^:?-{2,}:?$")


def _docx():
    try:
        import docx  # type: ignore

        return docx
    except Exception as exc:  # pragma: no cover - depends on the machine
        raise RuntimeError(f"Word support needs python-docx. {INSTALL_HINT}") from exc


def _pptx():
    try:
        import pptx  # type: ignore

        return pptx
    except Exception as exc:  # pragma: no cover - depends on the machine
        raise RuntimeError(f"PowerPoint support needs python-pptx. {INSTALL_HINT}") from exc


def _clean(line: str) -> str:
    return line.replace("**", "").replace("__", "").strip()


def _take_table(lines: list[str], start: int) -> tuple[list[list[str]], int]:
    """Read a run of ``| a | b |`` lines into rows, skipping separator rows."""
    rows: list[list[str]] = []
    index = start
    while index < len(lines):
        text = lines[index].strip()
        if not text.startswith("|"):
            break
        cells = [cell.strip() for cell in text.strip("|").split("|")]
        meaningful = [cell for cell in cells if cell]
        if meaningful and not all(SEPARATOR_CELL.fullmatch(cell) for cell in meaningful):
            rows.append(cells)
        index += 1
    return rows, index


def _resolve_image(value: str, base_dir: Path) -> Path:
    path = Path(value.strip())
    return path if path.is_absolute() else base_dir / path


# --------------------------------------------------------------------- Word

def _fill_document(document: Any, content: str, base_dir: Path) -> int:
    from docx.shared import Inches

    lines = content.splitlines()
    added = 0
    index = 0
    while index < len(lines):
        text = _clean(lines[index])

        image = IMAGE_RE.match(text)
        if image:
            target = _resolve_image(image.group(2), base_dir)
            if target.is_file():
                document.add_picture(str(target), width=Inches(5.5))
            else:
                document.add_paragraph(f"[image not found: {target}]")
            index += 1
            continue

        if text.startswith("|"):
            rows, index = _take_table(lines, index)
            if rows:
                columns = max(len(row) for row in rows)
                table = document.add_table(
                    rows=len(rows), cols=columns, style="Table Grid"
                )
                for row_index, row in enumerate(rows):
                    for column in range(columns):
                        cell = table.cell(row_index, column)
                        cell.text = row[column] if column < len(row) else ""
                added += 1
            continue

        if not text:
            index += 1
            continue

        if text.startswith("### "):
            document.add_heading(text[4:].strip(), level=3)
        elif text.startswith("## "):
            document.add_heading(text[3:].strip(), level=2)
        elif text.startswith("# "):
            document.add_heading(text[2:].strip(), level=1)
        elif text.startswith(("- ", "* ", "• ")):
            document.add_paragraph(text[2:].strip(), style="List Bullet")
        else:
            document.add_paragraph(text)
        added += 1
        index += 1
    return added


def write_docx(
    path: Path, title: str, content: str, append: bool = False
) -> dict[str, Any]:
    docx = _docx()
    path.parent.mkdir(parents=True, exist_ok=True)
    if append and path.is_file():
        document = docx.Document(str(path))
    else:
        document = docx.Document()
        if title.strip():
            document.add_heading(title.strip(), level=0)
    added = _fill_document(document, content, path.parent)
    if not added and not title.strip() and not append:
        document.add_paragraph(" ")
    document.save(str(path))
    return {"path": str(path), "paragraphs": added, "appended": bool(append)}


def read_docx(path: Path, limit: int = 12000) -> str:
    docx = _docx()
    if not path.is_file():
        raise FileNotFoundError(f"No Word document at {path}")
    document = docx.Document(str(path))
    lines = [paragraph.text for paragraph in document.paragraphs if paragraph.text.strip()]
    for table in document.tables:
        for row in table.rows:
            lines.append(" | ".join(cell.text.strip() for cell in row.cells))
    text = "\n".join(lines)
    return text[:limit] or "(empty document)"


# --------------------------------------------------------------- PowerPoint

def _slide_blocks(content: str) -> list[tuple[str, list[tuple[str, Any]]]]:
    """Split ``content`` into (title, items).

    Slides are separated by a line containing only ``---``. The first line of a
    block is the slide title; later lines become bullets, tables or pictures.
    """
    blocks: list[list[str]] = []
    current: list[str] = []
    for raw in content.splitlines():
        if raw.strip() in {"---", "***", "___"}:
            if current:
                blocks.append(current)
                current = []
            continue
        current.append(raw)
    if current:
        blocks.append(current)

    slides: list[tuple[str, list[tuple[str, Any]]]] = []
    for block in blocks:
        title: str | None = None
        items: list[tuple[str, Any]] = []
        index = 0
        while index < len(block):
            text = _clean(block[index])

            image = IMAGE_RE.match(text)
            if image:
                items.append(("image", image.group(2).strip()))
                index += 1
                continue

            if text.startswith("|"):
                rows, index = _take_table(block, index)
                if rows:
                    items.append(("table", rows))
                continue

            if not text:
                index += 1
                continue

            cleaned = re.sub(r"^(?:-|\*|•|\d+[.)])\s*", "", text)
            if title is None:
                title = cleaned
            elif cleaned:
                items.append(("bullet", cleaned))
            index += 1

        if title:
            slides.append((title, items))
    return slides


def write_pptx(
    path: Path, title: str, content: str
) -> dict[str, Any]:
    pptx = _pptx()
    from pptx.util import Inches

    path.parent.mkdir(parents=True, exist_ok=True)
    presentation = pptx.Presentation()

    cover = presentation.slides.add_slide(presentation.slide_layouts[0])
    cover.shapes.title.text = title.strip() or "Presentation"
    if len(cover.placeholders) > 1:
        cover.placeholders[1].text = "Prepared by J.A.R.V.I.S"

    for heading, items in _slide_blocks(content):
        slide = presentation.slides.add_slide(presentation.slide_layouts[1])
        slide.shapes.title.text = heading

        bullets = [value for kind, value in items if kind == "bullet"]
        visuals = [(kind, value) for kind, value in items if kind != "bullet"]
        cursor = Inches(1.6)

        if bullets and visuals:
            # Keep bullets clear of any table or picture underneath them.
            box_height = Inches(min(3.0, 0.4 * len(bullets) + 0.4))
            box = slide.shapes.add_textbox(Inches(0.6), cursor, Inches(8.8), box_height)
            frame = box.text_frame
            frame.word_wrap = True
            for position, bullet in enumerate(bullets):
                paragraph = frame.paragraphs[0] if position == 0 else frame.add_paragraph()
                paragraph.text = bullet
            cursor = cursor + box_height + Inches(0.15)
        elif bullets:
            frame = slide.placeholders[1].text_frame
            frame.clear()
            for position, bullet in enumerate(bullets):
                paragraph = frame.paragraphs[0] if position == 0 else frame.add_paragraph()
                paragraph.text = bullet
                paragraph.level = 0

        for kind, value in visuals:
            if kind == "table":
                rows = value
                columns = max(len(row) for row in rows)
                height = Inches(0.32) * len(rows)
                shape = slide.shapes.add_table(
                    len(rows), columns, Inches(0.6), cursor, Inches(8.8), height
                )
                for row_index, row in enumerate(rows):
                    for column in range(columns):
                        shape.table.cell(row_index, column).text = (
                            row[column] if column < len(row) else ""
                        )
                cursor = cursor + height + Inches(0.25)
            elif kind == "image":
                target = _resolve_image(value, path.parent)
                if target.is_file():
                    slide.shapes.add_picture(
                        str(target), Inches(0.8), cursor, width=Inches(8)
                    )
                    cursor = cursor + Inches(2.4)

    presentation.save(str(path))
    return {"path": str(path), "slides": len(presentation.slides)}


def read_pptx(path: Path, limit: int = 12000) -> str:
    pptx = _pptx()
    if not path.is_file():
        raise FileNotFoundError(f"No presentation at {path}")
    presentation = pptx.Presentation(str(path))
    out: list[str] = []
    for number, slide in enumerate(presentation.slides, start=1):
        out.append(f"[Slide {number}]")
        for shape in slide.shapes:
            if getattr(shape, "has_text_frame", False):
                text = "\n".join(
                    paragraph.text
                    for paragraph in shape.text_frame.paragraphs
                    if paragraph.text.strip()
                )
                if text:
                    out.append(text)
            elif getattr(shape, "has_table", False):
                for row in shape.table.rows:
                    out.append(" | ".join(cell.text for cell in row.cells))
    return "\n".join(out)[:limit] or "(empty presentation)"
