# AGENTS.md

## Project

JARVIS: Windows voice assistant. Python 3.12 aiohttp backend in `backend/`,
React and Vite frontend in `frontend/`.

## Commands

- Backend tests:
  `cd backend && python -m unittest discover -s bridge -p "test_*.py"`
- Frontend typecheck and build:
  `cd frontend && npx tsc -b && npx vite build`

## Rules

1. Work on one task at a time. Plan it and review the plan before coding.
2. Add a failing test first for every new behavior or bug fix.
3. Do not add a new regex or heuristic when three examples or a library can
   already cover the behavior. Explain any necessary exception.
4. Keep source files below 600 lines. Split a file before it becomes larger.
5. Remove dead code. Do not add "just in case" fallback layers.
6. Enforce approval policies for every tool. Do not add `shell=True` or
   shell-style command construction. Follow `docs/analysis/01_SECURITY_AND_SAFETY.md`.
7. Run tests and report actual output before saying work is complete.
8. Keep Urdu strings in UTF-8 and save text files without UTF-8 BOM.

