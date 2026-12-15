"""Collect related repository architecture checks before failing a check tier."""

import re
import sys
from collections.abc import Callable
from pathlib import Path


class CheckResults:
    def __init__(self, label: str):
        self.label = label
        self.errors: list[str] = []

    def require(self, condition: object, message: str | Callable[[], str]) -> None:
        if condition:
            return
        detail = message() if callable(message) else message
        self.errors.append(str(detail))

    def finish(self) -> None:
        if not self.errors:
            return
        print(f"{self.label} found {len(self.errors)} violation(s):", file=sys.stderr)
        for error in self.errors:
            print(f"  - {error}", file=sys.stderr)
        raise SystemExit(1)


def application_stylesheet_sources(repo_root: Path) -> str:
    stylesheet_root = repo_root / "apps" / "web" / "app" / "assets" / "stylesheets"
    index = (stylesheet_root / "application.css").read_text()
    imports = re.findall(r'(?m)^\s*@import url\("\./([^"\n]+\.css)"\) layer\([^)]+\);\s*$', index)
    return "\n".join((stylesheet_root / path).read_text() for path in imports)
