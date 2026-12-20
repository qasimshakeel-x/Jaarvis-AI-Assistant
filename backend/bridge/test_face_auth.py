import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aiohttp import web
from aiohttp.test_utils import TestClient, TestServer

from bridge.face_auth import FACE_COOKIE_NAME, PROFILE, FaceAuth


class FaceAuthTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temp_dir = tempfile.TemporaryDirectory()
        self.database = Path(self.temp_dir.name) / "jarvis.sqlite3"
        self.auth = FaceAuth(self.database, Path(self.temp_dir.name) / "models")
        app = web.Application(client_max_size=8 * 1024 * 1024)
        self.auth.add_routes(app)
        self.client = TestClient(TestServer(app))
        await self.client.start_server()
        self.embedding = [1.0] + [0.0] * 127
        self.frames = ["data:image/jpeg;base64,AA=="] * 5

    async def asyncTearDown(self) -> None:
        await self.client.close()
        self.temp_dir.cleanup()

    async def test_enrollment_stores_embeddings_and_authenticates_session(self) -> None:
        with patch.object(
            self.auth, "_extract_vectors", return_value=[self.embedding] * 5
        ):
            response = await self.client.post(
                "/face/enroll",
                json={"frames": self.frames},
                headers={"Origin": "http://localhost:5173"},
            )

        self.assertEqual(response.status, 200)
        self.assertEqual((await response.json())["saved"], 5)
        token = self.client.session.cookie_jar.filter_cookies(
            self.client.make_url("/")
        )[FACE_COOKIE_NAME].value
        self.assertTrue(self.auth.session_valid(token))
        restarted = FaceAuth(
            self.database, Path(self.temp_dir.name) / "models"
        )
        self.assertFalse(restarted.session_valid(token))

        with self.auth.store.connect() as con:
            rows = con.execute(
                "SELECT vector FROM face_samples WHERE profile=?", (PROFILE,)
            ).fetchall()
        self.assertEqual(len(rows), 5)
        self.assertEqual(len(json.loads(rows[0]["vector"])), 128)

    async def test_authentication_sets_session_and_logout_revokes_it(self) -> None:
        self.auth.store.enroll(PROFILE, [self.embedding] * 5)
        with patch.object(
            self.auth, "_face_vectors_per_frame", return_value=[[self.embedding]] * 3
        ):
            response = await self.client.post(
                "/face/auth",
                json={"frames": self.frames[:3]},
                headers={"Origin": "http://localhost:5173"},
            )

        self.assertEqual(response.status, 200)
        self.assertTrue((await response.json())["authenticated"])
        status = await self.client.get("/face/status")
        self.assertTrue((await status.json())["authenticated"])

        logout = await self.client.post(
            "/face/logout", headers={"Origin": "http://localhost:5173"}
        )
        self.assertEqual(logout.status, 200)
        self.assertFalse((await (await self.client.get("/face/status")).json())["authenticated"])

    async def test_owner_is_found_among_several_faces(self) -> None:
        self.auth.store.enroll(PROFILE, [self.embedding] * 5)
        stranger = [0.0, 1.0] + [0.0] * 126
        with patch.object(
            self.auth,
            "_face_vectors_per_frame",
            return_value=[[stranger, self.embedding], [self.embedding, stranger], [stranger, self.embedding]],
        ):
            response = await self.client.post(
                "/face/auth",
                json={"frames": self.frames[:3]},
                headers={"Origin": "http://localhost:5173"},
            )

        self.assertEqual(response.status, 200)
        body = await response.json()
        self.assertTrue(body["authenticated"])
        self.assertEqual(body["faces"], 2)

    async def test_strangers_only_are_rejected(self) -> None:
        self.auth.store.enroll(PROFILE, [self.embedding] * 5)
        stranger = [0.0, 1.0] + [0.0] * 126
        with patch.object(
            self.auth,
            "_face_vectors_per_frame",
            return_value=[[stranger], [stranger], [stranger]],
        ):
            response = await self.client.post(
                "/face/auth",
                json={"frames": self.frames[:3]},
                headers={"Origin": "http://localhost:5173"},
            )

        self.assertEqual(response.status, 401)
        self.assertFalse((await response.json())["authenticated"])

    async def test_remote_origin_is_rejected(self) -> None:
        response = await self.client.post(
            "/face/enroll",
            json={"frames": self.frames},
            headers={"Origin": "https://example.com"},
        )
        self.assertEqual(response.status, 403)

    async def test_reset_without_session_is_rejected_and_profile_remains(self) -> None:
        self.auth.store.enroll(PROFILE, [self.embedding] * 5)

        response = await self.client.post(
            "/face/reset",
            headers={"Origin": "http://localhost:5173"},
        )

        self.assertEqual(response.status, 401)
        self.assertGreater(self.auth.store.status(PROFILE)["samples"], 0)

    async def test_enroll_replace_or_append_without_session_is_rejected(self) -> None:
        self.auth.store.enroll(PROFILE, [self.embedding] * 5)

        for payload in (
            {"replace": True, "frames": self.frames},
            {"append": True, "frames": self.frames},
        ):
            with self.subTest(payload=list(payload)):
                with patch.object(
                    self.auth, "_extract_vectors", return_value=[self.embedding] * 5
                ):
                    response = await self.client.post(
                        "/face/enroll",
                        json=payload,
                        headers={"Origin": "http://localhost:5173"},
                    )
                self.assertEqual(response.status, 401)

    def test_lock_fails_closed_on_database_error(self) -> None:
        with (
            patch.object(self.auth, "recognition_available", return_value=True),
            patch.object(
                self.auth.store,
                "status",
                side_effect=RuntimeError("database unavailable"),
            ),
        ):
            self.assertTrue(self.auth.lock_active())

    def test_frame_validation_rejects_bad_counts_and_types(self) -> None:
        with self.assertRaisesRegex(ValueError, "between"):
            self.auth._validate_frames({"frames": ["one"]}, 3, 8)
        with self.assertRaisesRegex(ValueError, "invalid"):
            self.auth._validate_frames(
                {"frames": ["data:image/jpeg;base64,AA==", 123, "x"]}, 3, 8
            )


if __name__ == "__main__":
    unittest.main()
