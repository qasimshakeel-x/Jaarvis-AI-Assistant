"""Persistent, self-learning skills for JARVIS.

A skill is a reusable, parameterised workflow built only from existing tools.
JARVIS writes skills itself, either explicitly (``skill_create``) or by
noticing that the same successful multi-step workflow keeps repeating.

Example stored skill::

    name: "youtube play"
    steps: [
        {"tool": "youtube_search", "args": {"query": "{query}"}},
        {"tool": "youtube_play", "args": {"query": "{query}"}},
    ]

Only workflows made of known tools can run. The normal tool layer still
applies its own approvals, so a skill cannot bypass the approval gate.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

# Skill-management tools may never be embedded inside a skill (no recursion).
META_TOOLS = {"skill_create", "skill_list", "skill_run", "skill_delete"}

# Only safe, repeatable, read-only/navigation tools are auto-learned from
# conversation. State-changing tools can still be used in explicit skills,
# where the user asked for them.
AUTO_LEARN_TOOLS = {
    "clock",
    "web_search",
    "open_url",
    "youtube_search",
    "youtube_play",
    "youtube_control",
    "open_app",
    "browser",
    "task_list",
    "memory_list",
}

# Arguments that usually carry a user-supplied value are turned into
# placeholders when a workflow is learned automatically.
PARAMETER_KEYS = {
    "query",
    "url",
    "text",
    "name",
    "path",
    "cell",
    "sheet",
    "key",
    "command",
    "content",
    "target",
    "match",
    "selector",
}

NUMERIC_PARAMETER_NAMES = {"amount", "seconds", "start_seconds", "x", "y"}
PLACEHOLDER = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")

# Installed once on a fresh database so a new user has something to say yes to.
# Every entry is built from tools that already exist in the bridge, and the
# parameter names are the ones the model is most likely to pass.
DEFAULT_SKILLS: tuple[dict[str, Any], ...] = (
    {
        "name": "morning briefing",
        "description": "Read the time, pending tasks and saved memories in one pass.",
        "steps": [
            {"tool": "clock", "args": {}},
            {"tool": "task_list", "args": {"limit": 5}},
            {"tool": "memory_list", "args": {"limit": 10}},
        ],
        "parameters": [],
    },
    {
        "name": "youtube play",
        "description": "Search YouTube and play the top result.",
        "steps": [
            {"tool": "youtube_search", "args": {"query": "{query}"}},
            {"tool": "youtube_play", "args": {"query": "{query}"}},
        ],
        "parameters": [
            {"name": "query", "description": "What to play on YouTube.", "required": True}
        ],
    },
    {
        "name": "open app",
        "description": "Launch a Windows app by name.",
        "steps": [{"tool": "open_app", "args": {"name": "{name}"}}],
        "parameters": [
            {"name": "name", "description": "App to open.", "required": True}
        ],
    },
    {
        "name": "web lookup",
        "description": "Search the public web for an answer or a link.",
        "steps": [{"tool": "web_search", "args": {"query": "{query}"}}],
        "parameters": [
            {"name": "query", "description": "What to look up.", "required": True}
        ],
    },
    {
        "name": "research brief",
        "description": "Research a topic across several real web pages and cite the sources.",
        "steps": [{"tool": "research", "args": {"query": "{query}", "sources": 3}}],
        "parameters": [
            {"name": "query", "description": "Topic or question to research.", "required": True}
        ],
    },
    {
        "name": "inbox triage",
        "description": "Read unread mail and highlight what needs attention.",
        "steps": [{"tool": "email", "args": {"action": "inbox", "limit": 10}}],
        "parameters": [],
    },
    {
        "name": "write word report",
        "description": "Create a real .docx report with a title, headings and bullets.",
        "steps": [
            {
                "tool": "word",
                "args": {
                    "action": "create",
                    "path": "{path}",
                    "title": "{title}",
                    "content": "{content}",
                },
            }
        ],
        "parameters": [
            {"name": "path", "description": "Where to save the .docx.", "required": True},
            {"name": "title", "description": "Report title.", "required": True},
            {"name": "content", "description": "Body with '# ' headings and '- ' bullets.", "required": True},
        ],
    },
    {
        "name": "make slide deck",
        "description": "Create a real .pptx deck from titled slides.",
        "steps": [
            {
                "tool": "ppt",
                "args": {
                    "action": "create",
                    "path": "{path}",
                    "title": "{title}",
                    "content": "{content}",
                },
            }
        ],
        "parameters": [
            {"name": "path", "description": "Where to save the .pptx.", "required": True},
            {"name": "title", "description": "Deck title.", "required": True},
            {"name": "content", "description": "Slides separated by '---'.", "required": True},
        ],
    },
    {
        "name": "open project in vs code",
        "description": "Open a project folder in VS Code.",
        "steps": [{"tool": "dev", "args": {"action": "vscode", "path": "{path}"}}],
        "parameters": [
            {"name": "path", "description": "Project folder to open.", "required": True}
        ],
    },
)
IDENTIFIER = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def steps_signature(steps: list[dict[str, Any]]) -> str:
    shape = [
        {
            "tool": str(step.get("tool", "")),
            "keys": sorted((step.get("args") or {}).keys()),
        }
        for step in steps
    ]
    encoded = json.dumps(shape, ensure_ascii=False, sort_keys=True)
    return hashlib.sha1(encoded.encode("utf-8")).hexdigest()


def infer_parameter_names(steps: list[dict[str, Any]]) -> list[str]:
    names: list[str] = []
    for step in steps:
        for value in (step.get("args") or {}).values():
            if isinstance(value, str):
                for name in PLACEHOLDER.findall(value):
                    if name not in names:
                        names.append(name)
    return names


def parameterize_steps(
    steps: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Replace concrete user values with placeholders so a workflow is reusable."""
    parameters: list[dict[str, Any]] = []
    seen: dict[str, Any] = {}
    rendered_steps: list[dict[str, Any]] = []
    for step in steps:
        args: dict[str, Any] = {}
        for key, value in (step.get("args") or {}).items():
            if key in PARAMETER_KEYS and isinstance(value, (str, int, float)):
                text = str(value).strip()
                if text:
                    placeholder = key
                    suffix = 2
                    while placeholder in seen and seen[placeholder] != value:
                        placeholder = f"{key}_{suffix}"
                        suffix += 1
                    seen[placeholder] = value
                    if not any(item["name"] == placeholder for item in parameters):
                        parameters.append(
                            {
                                "name": placeholder,
                                "description": f"Value for {placeholder.replace('_', ' ')}.",
                                "required": True,
                            }
                        )
                    args[key] = "{" + placeholder + "}"
                    continue
            args[key] = value
        rendered_steps.append({"tool": str(step.get("tool", "")), "args": args})
    return rendered_steps, parameters


def render_args(
    args: dict[str, Any], values: dict[str, Any]
) -> tuple[dict[str, Any], list[str]]:
    """Substitute ``{placeholders}`` in a step's arguments.

    Returns the rendered arguments and any missing parameter names.
    """
    missing: list[str] = []

    def render(value: Any) -> Any:
        if isinstance(value, dict):
            return {key: render(item) for key, item in value.items()}
        if isinstance(value, list):
            return [render(item) for item in value]
        if not isinstance(value, str):
            return value
        names = PLACEHOLDER.findall(value)
        if not names:
            return value
        if len(names) == 1 and value.strip() == "{" + names[0] + "}":
            name = names[0]
            if name not in values:
                missing.append(name)
                return value
            raw = values[name]
            if name in NUMERIC_PARAMETER_NAMES and isinstance(raw, str):
                try:
                    return int(raw) if raw.strip().lstrip("-").isdigit() else float(raw)
                except ValueError:
                    return raw
            return raw

        def replace(match: re.Match[str]) -> str:
            name = match.group(1)
            if name not in values:
                missing.append(name)
                return match.group(0)
            return str(values[name])

        return PLACEHOLDER.sub(replace, value)

    return render(args), list(dict.fromkeys(missing))


def _clean_steps(
    steps: Any, allowed_tools: set[str] | None
) -> list[dict[str, Any]]:
    if not isinstance(steps, list) or not steps:
        raise ValueError("A skill needs at least one step.")
    if len(steps) > 20:
        raise ValueError("A skill may have at most 20 steps.")
    cleaned: list[dict[str, Any]] = []
    for raw_step in steps:
        if not isinstance(raw_step, dict):
            raise ValueError("Each skill step must be an object with tool and args.")
        tool = str(raw_step.get("tool") or "").strip()
        if not tool:
            raise ValueError("Each skill step needs a tool name.")
        if tool in META_TOOLS:
            raise ValueError("Skill-management tools cannot be used inside a skill.")
        if allowed_tools is not None and tool not in allowed_tools:
            raise ValueError(f"Unknown or disallowed skill tool: {tool}")
        raw_args = raw_step.get("args") or {}
        if not isinstance(raw_args, dict):
            raise ValueError(f"Arguments for {tool} must be an object.")
        args = {str(key): value for key, value in raw_args.items()}
        try:
            encoded = json.dumps(args, ensure_ascii=False)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"Arguments for {tool} are not JSON-serialisable.") from exc
        if len(encoded) > 4000:
            raise ValueError(f"Arguments for {tool} are too large.")
        cleaned.append({"tool": tool, "args": args})
    return cleaned


def _clean_parameters(
    parameters: Any, steps: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    cleaned: list[dict[str, Any]] = []
    seen: set[str] = set()
    if parameters:
        if not isinstance(parameters, list):
            raise ValueError("Skill parameters must be a list.")
        for raw in parameters:
            if isinstance(raw, str):
                name, description, required = raw, "", False
            elif isinstance(raw, dict):
                name = str(raw.get("name") or "")
                description = str(raw.get("description") or "")
                required = bool(raw.get("required", False))
            else:
                raise ValueError("Each skill parameter must be a name or an object.")
            name = name.strip().replace(" ", "_")
            if not IDENTIFIER.fullmatch(name):
                raise ValueError(f"Invalid skill parameter name: {name!r}")
            if name in seen:
                continue
            seen.add(name)
            cleaned.append(
                {
                    "name": name,
                    "description": description.strip()[:200],
                    "required": required,
                }
            )
    for name in infer_parameter_names(steps):
        if name in seen:
            continue
        seen.add(name)
        cleaned.append(
            {
                "name": name,
                "description": f"Value for {name.replace('_', ' ')}.",
                "required": True,
            }
        )
    return cleaned


class SkillStore:
    """SQLite-backed learned skills and workflow observations."""

    MAX_SKILLS = 100
    MAX_OBSERVATIONS = 300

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
                CREATE TABLE IF NOT EXISTS skills (
                    id TEXT PRIMARY KEY,
                    name TEXT NOT NULL COLLATE NOCASE UNIQUE,
                    description TEXT NOT NULL DEFAULT '',
                    parameters TEXT NOT NULL DEFAULT '[]',
                    steps TEXT NOT NULL,
                    signature TEXT NOT NULL DEFAULT '',
                    source TEXT NOT NULL DEFAULT 'user'
                        CHECK (source IN ('user', 'learned')),
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    use_count INTEGER NOT NULL DEFAULT 0,
                    last_used_at TEXT
                )
                """
            )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS skills_signature_idx ON skills(signature)"
            )
            connection.execute(
                """
                CREATE TABLE IF NOT EXISTS skill_observations (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    signature TEXT NOT NULL,
                    steps TEXT NOT NULL,
                    created_at TEXT NOT NULL
                )
                """
            )
            connection.execute(
                "CREATE INDEX IF NOT EXISTS skill_observations_signature_idx "
                "ON skill_observations(signature)"
            )

    @staticmethod
    def _escape_like(value: str) -> str:
        return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")

    @staticmethod
    def _row(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": str(row["id"]),
            "name": str(row["name"]),
            "description": str(row["description"]),
            "parameters": json.loads(row["parameters"] or "[]"),
            "steps": json.loads(row["steps"] or "[]"),
            "signature": str(row["signature"] or ""),
            "source": str(row["source"] or "user"),
            "created_at": str(row["created_at"]),
            "updated_at": str(row["updated_at"]),
            "use_count": int(row["use_count"] or 0),
            "last_used_at": row["last_used_at"],
        }

    def _get_with_connection(
        self, connection: sqlite3.Connection, skill_id: str
    ) -> dict[str, Any] | None:
        row = connection.execute(
            "SELECT * FROM skills WHERE id = ?", (skill_id,)
        ).fetchone()
        return self._row(row) if row is not None else None

    def find(self, name: str) -> dict[str, Any] | None:
        """Exact name/ID first, then a forgiving word-overlap match.

        Skills are invoked by voice, so "morning brief" has to reach
        "morning briefing" without the model knowing the stored spelling.
        """
        clean = " ".join(str(name).split()).strip()
        if not clean:
            return None
        exact = self.get(clean) or self.get_by_name(clean)
        if exact is not None:
            return exact
        lowered = clean.casefold()
        words = set(re.findall(r"[a-z0-9]+", lowered))
        if not words:
            return None
        best: dict[str, Any] | None = None
        best_score = 0.0
        for skill in self.list(limit=100):
            haystack = f"{skill['name']} {skill['description']}".casefold()
            if skill["name"].casefold() in lowered:
                score = 1.0
            else:
                hay_words = set(re.findall(r"[a-z0-9]+", haystack))
                matched = sum(
                    1
                    for word in words
                    if word in hay_words
                    or any(
                        len(word) >= 3 and candidate.startswith(word)
                        for candidate in hay_words
                    )
                )
                score = matched / max(1, len(words))
            if score > best_score:
                best, best_score = skill, score
        return best if best_score >= 0.6 else None

    DEFAULT_VERSION = 2

    def seed_defaults(self, version: int = DEFAULT_VERSION) -> list[dict[str, Any]]:
        """Install missing starter skills once per version.

        Versioned rather than "only when empty" so a new build can add skills to
        an existing database without resurrecting ones the user deleted.
        """
        created: list[dict[str, Any]] = []
        with self.connect() as connection:
            connection.execute(
                "CREATE TABLE IF NOT EXISTS skill_meta ("
                "key TEXT PRIMARY KEY, value TEXT NOT NULL)"
            )
            row = connection.execute(
                "SELECT value FROM skill_meta WHERE key = 'defaults_version'"
            ).fetchone()
            current = int(row["value"]) if row is not None else 0
        if current >= version:
            return created
        for spec in DEFAULT_SKILLS:
            try:
                if self.get_by_name(spec["name"]) is not None:
                    continue
                skill = self.create(
                    spec["name"],
                    spec["description"],
                    spec["steps"],
                    spec.get("parameters") or [],
                    source="user",
                )
            except (ValueError, sqlite3.Error):
                continue
            created.append(skill)
        with self.connect() as connection:
            connection.execute(
                "INSERT INTO skill_meta(key, value) VALUES('defaults_version', ?) "
                "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                (str(version),),
            )
        return created

    def count(self) -> int:
        with self.connect() as connection:
            row = connection.execute("SELECT COUNT(*) FROM skills").fetchone()
        return int(row[0])

    def create(
        self,
        name: str,
        description: str,
        steps: Any,
        parameters: Any = None,
        *,
        source: str = "user",
        allowed_tools: set[str] | None = None,
    ) -> dict[str, Any]:
        clean_name = " ".join(str(name or "").split()).strip()
        if not clean_name:
            raise ValueError("A skill name is required.")
        if len(clean_name) > 80:
            raise ValueError("Skill names must be 80 characters or fewer.")
        clean_source = str(source or "user").strip().lower()
        if clean_source not in {"user", "learned"}:
            clean_source = "user"
        clean_steps = _clean_steps(steps, allowed_tools)
        clean_parameters = _clean_parameters(parameters, clean_steps)
        clean_description = " ".join(str(description or "").split()).strip()[:500]
        signature = steps_signature(clean_steps)
        now = _now()

        with self.connect() as connection:
            if clean_source == "learned":
                existing = connection.execute(
                    "SELECT id FROM skills WHERE signature = ? LIMIT 1", (signature,)
                ).fetchone()
                if existing is not None:
                    skill = self._get_with_connection(connection, str(existing["id"]))
                    return {**(skill or {}), "created": False}

            existing = connection.execute(
                "SELECT id FROM skills WHERE name = ? COLLATE NOCASE", (clean_name,)
            ).fetchone()
            if existing is not None:
                skill_id = str(existing["id"])
                connection.execute(
                    """
                    UPDATE skills
                    SET name = ?, description = ?, parameters = ?, steps = ?,
                        signature = ?, source = ?, updated_at = ?
                    WHERE id = ?
                    """,
                    (
                        clean_name,
                        clean_description,
                        json.dumps(clean_parameters, ensure_ascii=False),
                        json.dumps(clean_steps, ensure_ascii=False),
                        signature,
                        clean_source,
                        now,
                        skill_id,
                    ),
                )
                created = False
            else:
                total = int(
                    connection.execute("SELECT COUNT(*) FROM skills").fetchone()[0]
                )
                if total >= self.MAX_SKILLS:
                    raise ValueError(
                        f"Skill limit reached ({self.MAX_SKILLS}). "
                        "Delete an old skill first."
                    )
                skill_id = uuid.uuid4().hex
                connection.execute(
                    """
                    INSERT INTO skills (
                        id, name, description, parameters, steps, signature,
                        source, created_at, updated_at, use_count, last_used_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
                    """,
                    (
                        skill_id,
                        clean_name,
                        clean_description,
                        json.dumps(clean_parameters, ensure_ascii=False),
                        json.dumps(clean_steps, ensure_ascii=False),
                        signature,
                        clean_source,
                        now,
                        now,
                    ),
                )
                created = True

            if clean_source == "learned":
                connection.execute(
                    "DELETE FROM skill_observations WHERE signature = ?", (signature,)
                )
            skill = self._get_with_connection(connection, skill_id)
        return {**(skill or {}), "created": created}

    def list(self, query: str = "", limit: int = 50) -> list[dict[str, Any]]:
        clean_query = " ".join(str(query).split())
        safe_limit = max(1, min(int(limit), 100))
        with self.connect() as connection:
            if clean_query:
                escaped = f"%{self._escape_like(clean_query)}%"
                rows = connection.execute(
                    """
                    SELECT * FROM skills
                    WHERE name LIKE ? ESCAPE '\\' OR description LIKE ? ESCAPE '\\'
                    ORDER BY use_count DESC, updated_at DESC
                    LIMIT ?
                    """,
                    (escaped, escaped, safe_limit),
                ).fetchall()
            else:
                rows = connection.execute(
                    """
                    SELECT * FROM skills
                    ORDER BY use_count DESC, updated_at DESC
                    LIMIT ?
                    """,
                    (safe_limit,),
                ).fetchall()
        return [self._row(row) for row in rows]

    def get(self, skill_id: str) -> dict[str, Any] | None:
        with self.connect() as connection:
            return self._get_with_connection(connection, str(skill_id).strip())

    def get_by_name(self, name: str) -> dict[str, Any] | None:
        clean_name = " ".join(str(name).split()).strip()
        if not clean_name:
            return None
        with self.connect() as connection:
            row = connection.execute(
                "SELECT * FROM skills WHERE name = ? COLLATE NOCASE", (clean_name,)
            ).fetchone()
        return self._row(row) if row is not None else None

    def get_by_signature(self, signature: str) -> dict[str, Any] | None:
        with self.connect() as connection:
            row = connection.execute(
                "SELECT * FROM skills WHERE signature = ? LIMIT 1", (signature,)
            ).fetchone()
        return self._row(row) if row is not None else None

    def delete(self, skill_id: str) -> dict[str, Any] | None:
        clean_id = str(skill_id).strip()
        if not clean_id:
            raise ValueError("A skill ID is required.")
        with self.connect() as connection:
            skill = self._get_with_connection(connection, clean_id)
            if skill is None:
                return None
            connection.execute("DELETE FROM skills WHERE id = ?", (clean_id,))
        return skill

    def mark_used(self, skill_id: str) -> None:
        with self.connect() as connection:
            connection.execute(
                "UPDATE skills SET use_count = use_count + 1, last_used_at = ? "
                "WHERE id = ?",
                (_now(), str(skill_id).strip()),
            )

    def record_observation(self, steps: Any) -> int:
        """Remember a successful multi-step workflow; return repeat count."""
        if not isinstance(steps, list) or len(steps) < 2:
            return 0
        clean_steps: list[dict[str, Any]] = []
        for step in steps:
            if not isinstance(step, dict):
                return 0
            tool = str(step.get("tool") or "").strip()
            if tool not in AUTO_LEARN_TOOLS:
                return 0
            args = step.get("args") or {}
            if not isinstance(args, dict):
                return 0
            clean_steps.append({"tool": tool, "args": args})
        signature = steps_signature(clean_steps)
        with self.connect() as connection:
            connection.execute(
                "INSERT INTO skill_observations (signature, steps, created_at) "
                "VALUES (?, ?, ?)",
                (
                    signature,
                    json.dumps(clean_steps, ensure_ascii=False),
                    _now(),
                ),
            )
            connection.execute(
                "DELETE FROM skill_observations WHERE id NOT IN ("
                "SELECT id FROM skill_observations ORDER BY id DESC LIMIT ?"
                ")",
                (self.MAX_OBSERVATIONS,),
            )
            row = connection.execute(
                "SELECT COUNT(*) FROM skill_observations WHERE signature = ?",
                (signature,),
            ).fetchone()
        return int(row[0])

    def repeated_workflows(
        self, min_repeats: int = 2, limit: int = 3
    ) -> list[dict[str, Any]]:
        safe_min = max(2, int(min_repeats))
        safe_limit = max(1, min(int(limit), 10))
        with self.connect() as connection:
            rows = connection.execute(
                """
                SELECT signature, COUNT(*) AS repeats, MAX(id) AS last_id
                FROM skill_observations
                GROUP BY signature
                HAVING COUNT(*) >= ?
                ORDER BY repeats DESC, last_id DESC
                LIMIT ?
                """,
                (safe_min, safe_limit * 3),
            ).fetchall()
            workflows: list[dict[str, Any]] = []
            for row in rows:
                signature = str(row["signature"])
                exists = connection.execute(
                    "SELECT 1 FROM skills WHERE signature = ? LIMIT 1",
                    (signature,),
                ).fetchone()
                if exists is not None:
                    continue
                observation = connection.execute(
                    "SELECT steps FROM skill_observations WHERE id = ?",
                    (int(row["last_id"]),),
                ).fetchone()
                if observation is None:
                    continue
                workflows.append(
                    {
                        "signature": signature,
                        "repeats": int(row["repeats"]),
                        "steps": json.loads(observation["steps"]),
                    }
                )
                if len(workflows) >= safe_limit:
                    break
        return workflows

    def _unique_name(self, base: str) -> str:
        clean = " ".join(str(base).split()).strip()[:70] or "learned skill"
        if self.get_by_name(clean) is None:
            return clean
        for index in range(2, 100):
            candidate = f"{clean} {index}"[:80]
            if self.get_by_name(candidate) is None:
                return candidate
        return f"{clean} {uuid.uuid4().hex[:6]}"[:80]

    def auto_learn(
        self, min_repeats: int = 2, limit: int = 3
    ) -> list[dict[str, Any]]:
        created: list[dict[str, Any]] = []
        for workflow in self.repeated_workflows(min_repeats, limit):
            steps, parameters = parameterize_steps(workflow["steps"])
            tools = list(dict.fromkeys(str(step["tool"]) for step in steps))
            base_name = " then ".join(tool.replace("_", " ") for tool in tools)
            name = self._unique_name(base_name)
            description = (
                "Learned from a repeated successful workflow: "
                + " then ".join(tools)
                + "."
            )
            skill = self.create(
                name,
                description,
                steps,
                parameters,
                source="learned",
                allowed_tools=AUTO_LEARN_TOOLS,
            )
            if skill.get("created"):
                created.append(skill)
        return created

    def summary(self, limit: int = 20) -> str:
        skills = self.list(limit=limit)
        if not skills:
            return "No learned skills yet."
        lines: list[str] = []
        for skill in skills:
            parameters = ", ".join(
                parameter["name"] for parameter in skill["parameters"]
            ) or "none"
            lines.append(
                f"- {skill['name']} (params: {parameters}; "
                f"used {skill['use_count']}x): {skill['description']}"
            )
        return "\n".join(lines)
