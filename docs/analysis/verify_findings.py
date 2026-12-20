"""Re-check the 2026-12-20 status notes of docs/analysis/*.md.

Run from the project root:
    python docs/analysis/verify_findings.py

Does not touch the real DB and makes no network calls.
"""
import asyncio
import re
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "backend"))

from aiohttp import web  # noqa: E402
from aiohttp.test_utils import TestClient, TestServer  # noqa: E402

from bridge.face_auth import PROFILE, FaceAuth  # noqa: E402

SERVER = (ROOT / "backend" / "bridge" / "python_server.py").read_text(encoding="utf-8")


def check_run_command_gate() -> None:
    """Current run_command uses local safe_readonly + shell_meta/taint, not the old blacklist."""
    first = SERVER.find("safe_readonly = re.compile(")
    second = SERVER.find("shell_meta = re.compile(")
    taint = SERVER.find('if context.get("tainted"):')
    shell = SERVER.find("shell=False")
    print("== run_command policy (current code) ==")
    print("safe_readonly present:", first != -1)
    print("shell_meta present:", second != -1)
    print("taint forces approval:", taint != -1 and taint > second)
    print("uses shell=False:", shell != -1)


async def check_face_reset() -> None:
    with tempfile.TemporaryDirectory() as directory:
        db = Path(directory) / "t.sqlite3"
        auth = FaceAuth(db)
        auth.store.enroll(PROFILE, [[0.1] * 128 for _ in range(6)], replace=True)
        print("\n== face endpoints (current code) ==")
        print("lock active after enrollment:", auth.lock_active())
        app = web.Application()
        auth.add_routes(app)
        async with TestClient(TestServer(app)) as client:
            response = await client.post(
                "/face/reset", headers={"Origin": "http://localhost:5173"}
            )
            print("POST /face/reset no session ->", response.status)
            status = await (await client.get("/face/status")).json()
            print("enrolled after reset attempt:", status.get("enrolled"))


def check_tts_limit() -> None:
    match = re.search(r"if len\(hits\) >= (\d+):", SERVER)
    print("\n== tts rate limits ==")
    print("first len(hits) limit in python_server.py:", match.group(1) if match else "not found")
    print("300/min present:", "if len(hits) >= 300:" in SERVER)


async def main() -> None:
    check_run_command_gate()
    await check_face_reset()
    check_tts_limit()


if __name__ == "__main__":
    asyncio.run(main())
