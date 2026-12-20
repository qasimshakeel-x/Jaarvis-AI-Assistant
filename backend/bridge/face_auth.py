"""Local-only face enrollment and session authentication."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import ipaddress
import json
import math
import os
import re
import secrets
import threading
import time
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any

# OpenCV is imported lazily in _cv2() so the bridge boots without it.
# numpy is imported lazily with OpenCV (see _cv2).
from aiohttp import web

from .face_store import FaceStore

PROFILE = "owner-sface-v1"
FACE_COOKIE_NAME = "jarvis_face_session"
SESSION_SECONDS = 12 * 60 * 60
COSINE_THRESHOLD = 0.363
MIN_ENROLL_FRAMES = 5
MAX_ENROLL_FRAMES = 30
MIN_AUTH_FRAMES = 3
MAX_AUTH_FRAMES = 8
MAX_FRAME_BYTES = 1_000_000
FACE_MODEL_DIR = Path(__file__).resolve().parents[2] / "db" / "face-models"

_MODELS = (
    (
        "face_detection_yunet_2023mar.onnx",
        "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_detection_yunet/face_detection_yunet_2023mar.onnx",
        232_589,
        "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
    ),
    (
        "face_recognition_sface_2021dec.onnx",
        "https://media.githubusercontent.com/media/opencv/opencv_zoo/main/models/face_recognition_sface/face_recognition_sface_2021dec.onnx",
        38_696_353,
        "0ba9fbfa01b5270c96627c4ef784da859931e02f04419c829e83484087c34e79",
    ),
)


def _cv2():
    """Import OpenCV on first use.

    The bridge has to start on a machine where OpenCV was never installed. An
    import-time failure here used to take the whole assistant down with it, so
    the import cost is now paid only when a face is actually being read.
    """
    import cv2

    return cv2


class FaceAuthError(ValueError):
    pass


def _local_origin(origin: str) -> bool:
    if not origin:
        return False
    try:
        parsed = urllib.parse.urlsplit(origin)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            return False
        hostname = parsed.hostname.lower()
        if hostname == "localhost":
            return True
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


class FaceAuth:
    def __init__(self, db_path: Path, model_dir: Path = FACE_MODEL_DIR):
        self.store = FaceStore(db_path)
        self.model_dir = model_dir
        self._model_lock = threading.Lock()
        self._detector: Any = None
        self._recognizer: Any = None
        self._sessions: dict[str, int] = {}
        self._available: bool | None = None

    def session_valid(self, token: str | None) -> bool:
        if not token:
            return False
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        now = int(time.time())
        self._sessions = {
            key: expires for key, expires in self._sessions.items() if expires > now
        }
        return self._sessions.get(token_hash, 0) > now

    def recognition_available(self) -> bool:
        """True when OpenCV is installed and face vectors can be computed."""
        if self._available is None:
            try:
                _cv2()
                self._available = True
            except Exception:
                self._available = False
        return bool(self._available)

    def lock_active(self) -> bool:
        """A face lock exists only if a profile is enrolled AND it can be checked.

        JARVIS_FACE_LOCK=0 is the deliberate, file-level escape for a broken
        camera. The UI itself has no bypass and never fails open.
        """
        if os.environ.get("JARVIS_FACE_LOCK", "1").strip().lower() in {
            "0", "off", "false", "no",
        }:
            return False
        try:
            enrolled = self.store.status(PROFILE)["samples"] > 0
        except Exception:
            return True
        return enrolled

    def _require_session(self, request: web.Request) -> None:
        if not self.session_valid(request.cookies.get(FACE_COOKIE_NAME)):
            raise web.HTTPUnauthorized(text="Face session required.")

    def _create_session(self, response: web.Response) -> None:
        token = secrets.token_urlsafe(32)
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        expires = int(time.time()) + SESSION_SECONDS
        self._sessions[token_hash] = expires
        response.set_cookie(
            FACE_COOKIE_NAME,
            token,
            httponly=True,
            secure=False,
            samesite="Strict",
            path="/",
        )

    def _delete_session(self, token: str | None) -> None:
        if not token:
            return
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        self._sessions.pop(token_hash, None)

    def _status(self, request: web.Request) -> dict[str, Any]:
        status = self.store.status(PROFILE)
        enrolled = status["samples"] > 0
        available = self.recognition_available()
        return {
            "ok": True,
            "available": available,
            "enrolled": enrolled,
            "lock": self.lock_active(),
            "samples": status["samples"],
            "lastEnrolledAt": status["lastEnrolledAt"],
            "authenticated": self.session_valid(
                request.cookies.get(FACE_COOKIE_NAME)
            ),
        }

    @staticmethod
    def _validate_frames(payload: Any, minimum: int, maximum: int) -> list[str]:
        if not isinstance(payload, dict):
            raise FaceAuthError("Camera frames were missing from the request.")
        frames = payload.get("frames")
        if frames is None:
            frames = payload.get("images")
        if frames is None and isinstance(payload.get("image"), str):
            frames = [payload["image"]]
        if not isinstance(frames, list):
            raise FaceAuthError("Camera frames were missing from the request.")
        frames = list(frames)
        if not minimum <= len(frames) <= maximum:
            raise FaceAuthError(
                f"Provide between {minimum} and {maximum} camera frames."
            )
        if any(not isinstance(frame, str) or len(frame) > 1_400_000 for frame in frames):
            raise FaceAuthError("A camera frame is invalid or too large.")
        return frames

    def _ensure_models(self) -> None:
        cv2 = _cv2()
        self.model_dir.mkdir(parents=True, exist_ok=True)
        for filename, url, expected_size, expected_hash in _MODELS:
            destination = self.model_dir / filename
            if destination.is_file():
                digest = hashlib.sha256(destination.read_bytes()).hexdigest()
                if destination.stat().st_size == expected_size and digest == expected_hash:
                    continue
                destination.unlink()

            temporary = destination.with_suffix(destination.suffix + ".download")
            try:
                request = urllib.request.Request(
                    url, headers={"User-Agent": "JARVIS-local-face-auth"}
                )
                with urllib.request.urlopen(request, timeout=90) as response:
                    digest = hashlib.sha256()
                    size = 0
                    with temporary.open("wb") as output:
                        while True:
                            chunk = response.read(1024 * 1024)
                            if not chunk:
                                break
                            size += len(chunk)
                            if size > expected_size:
                                raise FaceAuthError(
                                    f"Unexpected model size for {filename}."
                                )
                            digest.update(chunk)
                            output.write(chunk)
                if size != expected_size or digest.hexdigest() != expected_hash:
                    raise FaceAuthError(f"Model verification failed for {filename}.")
                os.replace(temporary, destination)
            except Exception:
                temporary.unlink(missing_ok=True)
                raise

        detector_path = str(self.model_dir / _MODELS[0][0])
        recognizer_path = str(self.model_dir / _MODELS[1][0])
        self._detector = cv2.FaceDetectorYN.create(
            detector_path, "", (320, 320), 0.85, 0.3, 5000
        )
        self._recognizer = cv2.FaceRecognizerSF.create(recognizer_path, "")

    @staticmethod
    def _decode_frame(value: str) -> np.ndarray:
        import numpy as np

        cv2 = _cv2()
        match = re.fullmatch(r"data:image/(?:jpeg|png);base64,([A-Za-z0-9+/]+=*)", value)
        if not match:
            raise FaceAuthError("Camera frames must be JPEG or PNG images.")
        try:
            content = base64.b64decode(match.group(1), validate=True)
        except ValueError as exc:
            raise FaceAuthError("A camera frame could not be decoded.") from exc
        if not content or len(content) > MAX_FRAME_BYTES:
            raise FaceAuthError("A camera frame is empty or too large.")
        image = cv2.imdecode(np.frombuffer(content, dtype=np.uint8), cv2.IMREAD_COLOR)
        if image is None or image.shape[0] < 160 or image.shape[1] < 160:
            raise FaceAuthError("A camera frame has insufficient image detail.")
        return image

    def _face_vectors_per_frame(self, frames: list[str]) -> list[list[list[float]]]:
        """Every detected face vector, grouped per camera frame.

        Multiple faces are read rather than rejected: the owner has to be found
        among whoever is in front of the camera. Enrollment still refuses a
        crowd (see _extract_vectors), because a profile must be one person.
        """
        import numpy as np

        with self._model_lock:
            if self._detector is None or self._recognizer is None:
                self._ensure_models()
            per_frame: list[list[list[float]]] = []
            for encoded in frames:
                image = self._decode_frame(encoded)
                height, width = image.shape[:2]
                self._detector.setInputSize((width, height))
                _, faces = self._detector.detect(image)
                vectors: list[list[float]] = []
                if faces is not None:
                    for face in faces:
                        if min(float(face[2]), float(face[3])) < 64:
                            continue
                        aligned = self._recognizer.alignCrop(image, face)
                        feature = (
                            self._recognizer.feature(aligned)
                            .reshape(-1)
                            .astype(np.float32)
                        )
                        norm = float(np.linalg.norm(feature))
                        if norm == 0 or not math.isfinite(norm):
                            continue
                        vectors.append((feature / norm).astype(float).tolist())
                per_frame.append(vectors)
        return per_frame

    def _extract_vectors(self, frames: list[str]) -> list[list[float]]:
        """Strict single-face vectors, used for enrollment."""
        vectors: list[list[float]] = []
        for frame_vectors in self._face_vectors_per_frame(frames):
            if len(frame_vectors) > 1:
                raise FaceAuthError(
                    "More than one face is visible. Ensure only you are in frame."
                )
            vectors.extend(frame_vectors)
        return vectors

    def _match(self, frames: list[str]) -> dict[str, Any]:
        per_frame = self._face_vectors_per_frame(frames)
        usable = sum(1 for vectors in per_frame if vectors)
        if usable < MIN_AUTH_FRAMES:
            return {
                "ok": True,
                "authenticated": False,
                "reason": "not_enough_faces",
                "usableFrames": usable,
                "score": 0.0,
            }

        frame_matches: list[bool] = []
        scores: list[float] = []
        faces_seen = 0
        for vectors in per_frame:
            faces_seen = max(faces_seen, len(vectors))
            best: dict[str, Any] | None = None
            for vector in vectors:
                result = self.store.authenticate(
                    vector, PROFILE, threshold=COSINE_THRESHOLD
                )
                scores.append(float(result["score"]))
                if best is None or float(result["score"]) > float(best["score"]):
                    best = result
            frame_matches.append(bool(best and best["authenticated"]))

        matched = sum(1 for flag in frame_matches if flag)
        needed = math.ceil(len(frame_matches) * 2 / 3)
        return {
            "ok": True,
            "authenticated": matched >= needed,
            "reason": "match" if matched >= needed else "low_similarity",
            "usableFrames": usable,
            "faces": faces_seen,
            "score": round(max(scores), 4) if scores else 0.0,
            "threshold": COSINE_THRESHOLD,
        }

    async def status_handler(self, request: web.Request) -> web.Response:
        response = web.json_response(self._status(request))
        response.headers["Cache-Control"] = "no-store"
        return response

    async def enroll_handler(self, request: web.Request) -> web.Response:
        if not _local_origin(request.headers.get("Origin", "")):
            raise web.HTTPForbidden(text="Local browser origin required.")
        try:
            payload = await request.json()
        except Exception:
            payload = {}
        force = bool(payload.get("replace")) if isinstance(payload, dict) else False
        append = bool(payload.get("append")) if isinstance(payload, dict) else False
        if force or append:
            self._require_session(request)
        elif self.store.status(PROFILE)["samples"] > 0:
            raise web.HTTPConflict(
                text="A face profile already exists. Use Reset Face to re-enroll."
            )
        try:
            frames = self._validate_frames(
                payload, MIN_ENROLL_FRAMES, MAX_ENROLL_FRAMES
            )
            vectors = await asyncio.to_thread(self._extract_vectors, frames)
            if len(vectors) < MIN_ENROLL_FRAMES:
                raise FaceAuthError(
                    "Not enough clear face frames. Face the camera and move slowly through a few angles."
                )
            result = self.store.enroll(PROFILE, vectors, replace=force)
            response = web.json_response(
                {
                    "ok": True,
                    "enrolled": True,
                    "saved": result["saved"],
                    "authenticated": True,
                }
            )
            self._create_session(response)
            return response
        except FaceAuthError as exc:
            raise web.HTTPBadRequest(text=str(exc)) from exc
        except (json.JSONDecodeError, UnicodeDecodeError, web.HTTPBadRequest) as exc:
            raise web.HTTPBadRequest(text="Invalid face enrollment request.") from exc
        except Exception as exc:
            raise web.HTTPServiceUnavailable(
                text=f"Local face recognition is unavailable: {exc}"
            ) from exc

    async def authenticate_handler(self, request: web.Request) -> web.Response:
        if not _local_origin(request.headers.get("Origin", "")):
            raise web.HTTPForbidden(text="Local browser origin required.")
        if self.store.status(PROFILE)["samples"] == 0:
            raise web.HTTPConflict(text="Enroll your face before authenticating.")
        try:
            frames = self._validate_frames(
                await request.json(), MIN_AUTH_FRAMES, MAX_AUTH_FRAMES
            )
            result = await asyncio.to_thread(self._match, frames)
            if result["authenticated"]:
                response = web.json_response(result)
                self._create_session(response)
                return response
            response = web.json_response(result, status=401)
            return response
        except FaceAuthError as exc:
            raise web.HTTPBadRequest(text=str(exc)) from exc
        except (json.JSONDecodeError, UnicodeDecodeError, web.HTTPBadRequest) as exc:
            raise web.HTTPBadRequest(text="Invalid face authentication request.") from exc
        except Exception as exc:
            raise web.HTTPServiceUnavailable(
                text=f"Local face recognition is unavailable: {exc}"
            ) from exc

    async def bypass_handler(self, request: web.Request) -> web.Response:
        """No browser-side bypass exists. A face scan is the only way in.

        A broken camera is handled deliberately, outside the UI, by setting
        JARVIS_FACE_LOCK=0 in backend\\.env and restarting the bridge.
        """
        if not _local_origin(request.headers.get("Origin", "")):
            raise web.HTTPForbidden(text="Local browser origin required.")
        raise web.HTTPForbidden(
            text="Face verification is required. Browser bypass is disabled."
        )

    async def logout_handler(self, request: web.Request) -> web.Response:
        if not _local_origin(request.headers.get("Origin", "")):
            raise web.HTTPForbidden(text="Local browser origin required.")
        self._delete_session(request.cookies.get(FACE_COOKIE_NAME))
        response = web.json_response({"ok": True, "authenticated": False})
        response.del_cookie(FACE_COOKIE_NAME, path="/")
        return response

    async def reset_handler(self, request: web.Request) -> web.Response:
        if not _local_origin(request.headers.get("Origin", "")):
            raise web.HTTPForbidden(text="Local browser origin required.")
        self._require_session(request)
        self._delete_session(request.cookies.get(FACE_COOKIE_NAME))
        self.store.clear(PROFILE)
        response = web.json_response({"ok": True, "enrolled": False, "authenticated": False, "cleared": True})
        response.del_cookie(FACE_COOKIE_NAME, path="/")
        response.headers["Cache-Control"] = "no-store"
        return response

    def add_routes(self, app: web.Application) -> None:
        app.router.add_get("/face/status", self.status_handler)
        app.router.add_post("/face/enroll", self.enroll_handler)
        app.router.add_post("/face/auth", self.authenticate_handler)
        app.router.add_post("/face/logout", self.logout_handler)
        app.router.add_post("/face/bypass", self.bypass_handler)
        app.router.add_post("/face/reset", self.reset_handler)
