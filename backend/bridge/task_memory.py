"""Persistent, local task memory for JARVIS."""

from __future__ import annotations

import sqlite3
import uuid
import re
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator


def completion_is_explicit(user_text: str) -> bool:
    text = user_text.lower()
    if "?" in text or "؟" in text:
        return False
    phrases = (
        r"\b(?:i(?:'m| am)\s+)?(?:done|finished|completed)\b",
        r"\b(?:task|kaam)\b.{0,50}\b(?:is\s+)?(?:done|finished|complete|completed)\b",
        r"\b(?:ho gaya|hogaya|kaam ho gaya|kar liya|mukammal)\b",
        r"(?:کام|کام\s*مکمل).{0,30}(?:ہو گیا|مکمل ہو گیا|کر لیا)",
    )
    if not any(re.search(phrase, text) for phrase in phrases):
        return False
    return not bool(
        re.search(
            r"\b(?:not|isn't|is not|don't|do not|never|mat|nahi|nahin)\b.{0,35}"
            r"\b(?:done|finished|completed|complete|ho gaya|hogaya)\b",
            text,
        )
    )


def add_intent_is_explicit(user_text: str) -> bool:
    return bool(
        re.search(
            r"\b(?:remember\s+(?:to|that|this|my|for me|i\b)\b|"
            r"remind me(?:\s+to)?\b|add\s+(?:this\s+)?(?:to\s+)?(?:my\s+)?(?:task|to-?do)\b|"
            r"make (?:this )?a to-?do|save this task|my task list)\b|"
            r"\b(?:yaad rakh|yaad rakhna|task mein daal|kaam yaad rakh)\b|"
            r"(?:یاد رکھ|کام یاد رکھ|کاموں کی فہرست میں)",
            user_text,
            re.IGNORECASE,
        )
    )


class TaskStore:
    def __init__(self, database_path: str | Path) -> None:
        self.database_path = Path(database_path)
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        self.initialize()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(self.database_path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 10000")
        try:
            yield connection
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def initialize(self) -> None:
        with self.connect() as connection:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS tasks (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 300),
                    notes TEXT NOT NULL DEFAULT '',
                    due_at TEXT,
                    priority TEXT NOT NULL DEFAULT 'normal'
                        CHECK (priority IN ('low', 'normal', 'high')),
                    created_at TEXT NOT NULL
                )
                """
            )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS tasks_due_at_idx ON tasks(due_at)"
            )

    def add(
        self,
        title: str,
        *,
        notes: str = "",
        due_at: str | None = None,
        priority: str = "normal",
    ) -> dict[str, Any]:
        clean_title = " ".join(str(title).split())
        clean_notes = str(notes).strip()
        clean_priority = str(priority).strip().lower()
        if not clean_title:
            raise ValueError("A task title is required.")
        if len(clean_title) > 300:
            raise ValueError("Task titles must be 300 characters or fewer.")
        if len(clean_notes) > 2000:
            raise ValueError("Task notes must be 2000 characters or fewer.")
        if clean_priority not in {"low", "normal", "high"}:
            raise ValueError("Priority must be low, normal, or high.")
        if due_at:
            clean_due_at = str(due_at).strip()
            try:
                datetime.fromisoformat(clean_due_at.replace("Z", "+00:00"))
            except ValueError as exc:
                raise ValueError("Due date must be an ISO date or datetime.") from exc
        else:
            clean_due_at = None

        task = {
            "id": uuid.uuid4().hex,
            "title": clean_title,
            "notes": clean_notes,
            "due_at": clean_due_at,
            "priority": clean_priority,
            "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        with self.connect() as connection:
            connection.execute(
                """
                INSERT INTO tasks (id, title, notes, due_at, priority, created_at)
                VALUES (:id, :title, :notes, :due_at, :priority, :created_at)
                """,
                task,
            )
        return task

    def list(self, query: str = "", limit: int = 50) -> list[dict[str, Any]]:
        clean_query = " ".join(str(query).split())
        safe_limit = max(1, min(int(limit), 100))
        with self.connect() as connection:
            if clean_query:
                rows = connection.execute(
                    """
                    SELECT id, title, notes, due_at, priority, created_at
                    FROM tasks
                    WHERE title LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\'
                    ORDER BY
                        CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
                        CASE WHEN due_at IS NULL THEN 1 ELSE 0 END,
                        due_at, created_at
                    LIMIT ?
                    """,
                    (
                        f"%{self._escape_like(clean_query)}%",
                        f"%{self._escape_like(clean_query)}%",
                        safe_limit,
                    ),
                ).fetchall()
            else:
                rows = connection.execute(
                    """
                    SELECT id, title, notes, due_at, priority, created_at
                    FROM tasks
                    ORDER BY
                        CASE priority WHEN 'high' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
                        CASE WHEN due_at IS NULL THEN 1 ELSE 0 END,
                        due_at, created_at
                    LIMIT ?
                    """,
                    (safe_limit,),
                ).fetchall()
        return [dict(row) for row in rows]

    def count(self) -> int:
        with self.connect() as connection:
            row = connection.execute("SELECT COUNT(*) FROM tasks").fetchone()
        return int(row[0])

    def get(self, task_id: str) -> dict[str, Any] | None:
        with self.connect() as connection:
            row = connection.execute(
                "SELECT id, title FROM tasks WHERE id = ?", (str(task_id).strip(),)
            ).fetchone()
        return dict(row) if row is not None else None

    def complete(self, task_id: str) -> dict[str, Any] | None:
        clean_id = str(task_id).strip()
        if not clean_id:
            raise ValueError("A task ID is required.")
        with self.connect() as connection:
            row = connection.execute(
                "SELECT id, title FROM tasks WHERE id = ?", (clean_id,)
            ).fetchone()
            if row is None:
                return None
            connection.execute("DELETE FROM tasks WHERE id = ?", (clean_id,))
        return dict(row)

    @staticmethod
    def _escape_like(value: str) -> str:
        return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class MemoryStore:
    """Durable user memories and recent conversation history in SQLite."""

    MAX_CONVERSATION_ROWS = 200

    def __init__(self, database_path: str | Path) -> None:
        self.database_path = Path(database_path)
        self.database_path.parent.mkdir(parents=True, exist_ok=True)
        self.initialize()

    @contextmanager
    def connect(self) -> Iterator[sqlite3.Connection]:
        connection = sqlite3.connect(self.database_path, timeout=10)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA busy_timeout = 10000")
        try:
            yield connection
            connection.commit()
        except Exception:
            connection.rollback()
            raise
        finally:
            connection.close()

    def initialize(self) -> None:
        with self.connect() as connection:
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS memories (
                    id TEXT PRIMARY KEY,
                    content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
                    kind TEXT NOT NULL DEFAULT 'fact'
                        CHECK (kind IN ('fact', 'preference', 'note', 'profile')),
                    created_at TEXT NOT NULL
                )
                """
            )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS memories_created_at_idx ON memories(created_at)"
            )
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS conversation (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
                    content TEXT NOT NULL CHECK (length(content) BETWEEN 1 AND 8000),
                    created_at TEXT NOT NULL
                )
                """
            )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS conversation_created_at_idx ON conversation(created_at)"
            )

    def remember(self, content: str, kind: str = "fact") -> dict[str, Any]:
        clean_content = " ".join(str(content).split())
        clean_kind = str(kind or "fact").strip().lower()
        if not clean_content:
            raise ValueError("Memory content is required.")
        if len(clean_content) > 2000:
            raise ValueError("Memories must be 2000 characters or fewer.")
        if clean_kind not in {"fact", "preference", "note", "profile"}:
            raise ValueError("Memory kind must be fact, preference, note, or profile.")
        memory = {
            "id": uuid.uuid4().hex,
            "content": clean_content,
            "kind": clean_kind,
            "created_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        with self.connect() as connection:
            existing = connection.execute(
                "SELECT id, content, kind, created_at FROM memories "
                "WHERE content = ? AND kind = ? ORDER BY created_at LIMIT 1",
                (clean_content, clean_kind),
            ).fetchone()
            if existing is not None:
                return dict(existing)
            connection.execute(
                """
                INSERT INTO memories (id, content, kind, created_at)
                VALUES (:id, :content, :kind, :created_at)
                """,
                memory,
            )
        return memory

    def list(self, query: str = "", limit: int = 50) -> list[dict[str, Any]]:
        clean_query = " ".join(str(query).split())
        safe_limit = max(1, min(int(limit), 100))
        with self.connect() as connection:
            if clean_query:
                rows = connection.execute(
                    """
                    SELECT id, content, kind, created_at
                    FROM memories
                    WHERE content LIKE ? ESCAPE '\\' OR kind LIKE ? ESCAPE '\\'
                    ORDER BY created_at DESC, id DESC
                    LIMIT ?
                    """,
                    (
                        f"%{TaskStore._escape_like(clean_query)}%",
                        f"%{TaskStore._escape_like(clean_query)}%",
                        safe_limit,
                    ),
                ).fetchall()
            else:
                rows = connection.execute(
                    """
                    SELECT id, content, kind, created_at
                    FROM memories
                    ORDER BY created_at DESC, id DESC
                    LIMIT ?
                    """,
                    (safe_limit,),
                ).fetchall()
        return [dict(row) for row in rows]

    def get(self, memory_id: str) -> dict[str, Any] | None:
        with self.connect() as connection:
            row = connection.execute(
                "SELECT id, content, kind, created_at FROM memories WHERE id = ?",
                (str(memory_id).strip(),),
            ).fetchone()
        return dict(row) if row is not None else None

    def forget(self, memory_id: str) -> dict[str, Any] | None:
        clean_id = str(memory_id).strip()
        if not clean_id:
            raise ValueError("A memory ID is required.")
        with self.connect() as connection:
            row = connection.execute(
                "SELECT id, content, kind FROM memories WHERE id = ?", (clean_id,)
            ).fetchone()
            if row is None:
                return None
            connection.execute("DELETE FROM memories WHERE id = ?", (clean_id,))
        return dict(row)

    def count(self) -> int:
        with self.connect() as connection:
            row = connection.execute("SELECT COUNT(*) FROM memories").fetchone()
        return int(row[0])

    def add_message(self, role: str, content: str) -> None:
        clean_role = str(role).strip().lower()
        clean_content = str(content).strip()[:8000]
        if clean_role not in {"user", "assistant"} or not clean_content:
            return
        with self.connect() as connection:
            connection.execute(
                """
                INSERT INTO conversation (role, content, created_at)
                VALUES (?, ?, ?)
                """,
                (
                    clean_role,
                    clean_content,
                    datetime.now(timezone.utc).isoformat(timespec="seconds"),
                ),
            )
            connection.execute(
                """
                DELETE FROM conversation
                WHERE id NOT IN (
                    SELECT id FROM conversation ORDER BY id DESC LIMIT ?
                )
                """,
                (self.MAX_CONVERSATION_ROWS,),
            )

    def add_exchange(self, user_text: str, assistant_text: str) -> None:
        self.add_message("user", user_text)
        self.add_message("assistant", assistant_text)

    def recent_messages(self, limit: int = 12) -> list[dict[str, str]]:
        safe_limit = max(1, min(int(limit), 50))
        with self.connect() as connection:
            rows = connection.execute(
                """
                SELECT role, content FROM conversation
                ORDER BY id DESC LIMIT ?
                """,
                (safe_limit,),
            ).fetchall()
        return [
            {"role": str(row["role"]), "content": str(row["content"])}
            for row in reversed(rows)
        ]
