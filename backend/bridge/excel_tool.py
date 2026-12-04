"""Small .xlsx worker for the JARVIS bridge.

The bridge passes one JSON argument (an args array, never a shell string) and
reads one JSON line back. Keeping this in a file makes it testable on its own
and keeps spreadsheet details out of the server.
"""

import json
import os
import sys

from openpyxl import Workbook, load_workbook
from openpyxl.utils.cell import range_boundaries


def finish(ok, message, **extra):
    print(json.dumps({"ok": ok, "message": message, **extra}, ensure_ascii=False))
    sys.exit(0 if ok else 1)


def book_for(path, create):
    if not path.lower().endswith((".xlsx", ".xlsm")):
        finish(False, "Excel tool works with .xlsx/.xlsm files. Use .xlsx.")
    if create and not os.path.exists(path):
        wb = Workbook()
        wb.active.title = "Sheet1"
        return wb
    if not os.path.exists(path):
        finish(False, f"File does not exist: {path}")
    return load_workbook(path)


def sheet_for(wb, name, create=False):
    name = str(name or "").strip() or "Sheet1"
    if name in wb.sheetnames:
        return wb[name]
    if create:
        return wb.create_sheet(title=name)
    return wb[wb.sheetnames[0]]


def write_rows(ws, cell, rows):
    if not isinstance(rows, list) or not rows:
        finish(False, "No values were given to write.")
    if not all(isinstance(r, list) for r in rows):
        rows = [[r] for r in rows]
    if ":" in str(cell):
        finish(False, "Use a single start cell such as A1 for a row/column write.")
    start_col, start_row, _, _ = range_boundaries(f"{cell}:{cell}")
    for offset, row in enumerate(rows):
        for col, item in enumerate(row):
            ws.cell(row=start_row + offset, column=start_col + col, value=item)
    return f"{len(rows)} row(s) written at {cell}"


def main():
    try:
        op = json.loads(sys.argv[1])
    except Exception as exc:
        finish(False, f"Invalid Excel request: {exc}")

    action = str(op.get("action", "")).lower()
    path = str(op.get("path", ""))
    if not path:
        finish(False, "A workbook path is required.")
    parent = os.path.dirname(path)
    if parent:
        os.makedirs(parent, exist_ok=True)

    try:
        if action == "new_workbook":
            wb = book_for(path, create=True)
            wb.active.title = str(op.get("sheet") or "Sheet1")
            msg = f"Created {path} with sheet {wb.active.title}"
            if op.get("values"):
                msg += "; " + write_rows(wb.active, op.get("cell") or "A1", op["values"])
            wb.save(path)
            finish(True, msg)

        wb = book_for(path, create=False)

        if action == "create_sheet":
            name = str(op.get("sheet") or op.get("new_sheet") or "").strip()
            if not name:
                finish(False, "Give the new sheet a name.")
            if name in wb.sheetnames:
                finish(False, f"Sheet already exists: {name}")
            wb.create_sheet(title=name)
            wb.save(path)
            finish(True, f"Created sheet {name} in {path}")

        if action == "write":
            ws = sheet_for(wb, op.get("sheet"), create=True)
            cell = str(op.get("cell") or "A1")
            if op.get("value") is not None and not op.get("values"):
                ws[cell] = op["value"]
                msg = f"Wrote {cell} = {op['value']}"
            else:
                msg = write_rows(ws, cell, op.get("values"))
            wb.save(path)
            finish(True, f"{msg} in sheet {ws.title} of {path}")

        if action == "read":
            ws = sheet_for(wb, op.get("sheet"))
            cell = str(op.get("cell") or "A1")
            if ":" in cell:
                rows = [[getattr(v, "value", v) for v in row] for row in ws[cell]]
                text = "\n".join("\t".join("" if v is None else str(v) for v in row) for row in rows)
            else:
                text = str(ws[cell].value)
            finish(True, text[:8000] or "(empty)", sheet=ws.title)

        finish(False, f"Unknown Excel action: {action}")
    except Exception as exc:
        finish(False, f"Excel error: {exc}")


if __name__ == "__main__":
    main()
