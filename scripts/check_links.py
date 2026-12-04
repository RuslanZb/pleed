"""Check the links of the user documentation: README*.md, CONTRIBUTING.md and docs/**/*.md.

    python3 scripts/check_links.py              # relative links and anchors (fails on a broken one)
    python3 scripts/check_links.py --external   # also try every http(s) link (report only)

Relative links must name a file that exists; an anchor (``file.md#section`` or ``#section``) must match a
heading of the target, slugged the way GitHub does it. External links get a HEAD (then a GET) with a short
timeout; a failure is printed but never fails the run, so a flaky network does not break CI. Links inside
code blocks and inline code are ignored. Planning documents (docs/plans/) are not user documentation and
are skipped. Standard library only.
"""

from __future__ import annotations

import argparse
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import unquote

ROOT = Path(__file__).resolve().parent.parent
SKIP_DIRS = {"plans"}
LINK = re.compile(r"!?\[(?:[^\[\]]|\[[^\]]*\])*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
HTML_SRC = re.compile(r"""<(?:img|a)\b[^>]*?\b(?:src|href)=["']([^"']+)["']""", re.IGNORECASE)
FENCE = re.compile(r"^\s*(```|~~~)")
INLINE_CODE = re.compile(r"`[^`]*`")
HEADING = re.compile(r"^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$")
HTML_ANCHOR = re.compile(r"""<a\s+(?:name|id)=["']([^"']+)["']""", re.IGNORECASE)


def documents() -> list[Path]:
    found = sorted(ROOT.glob("README*.md")) + [ROOT / "CONTRIBUTING.md"]
    for path in sorted((ROOT / "docs").rglob("*.md")):
        if not SKIP_DIRS & set(path.relative_to(ROOT / "docs").parts[:-1]):
            found.append(path)
    return [p for p in found if p.is_file()]


def prose_lines(text: str) -> list[tuple[int, str]]:
    """(line number, line) outside fenced code blocks, with inline code removed."""
    lines: list[tuple[int, str]] = []
    fenced = False
    for number, line in enumerate(text.splitlines(), start=1):
        if FENCE.match(line):
            fenced = not fenced
            continue
        if not fenced:
            lines.append((number, INLINE_CODE.sub("", line)))
    return lines


def slug(heading: str) -> str:
    """GitHub's anchor for a heading: markup dropped, lower case, punctuation removed, spaces to hyphens."""
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", heading)  # links and images: their text
    text = re.sub(r"<[^>]+>", "", text)
    text = re.sub(r"[^\w\- ]", "", text.lower())  # backticks, *, ~ and other punctuation go; _ stays
    return text.replace(" ", "-")


def anchors(path: Path, cache: dict[Path, set[str]]) -> set[str]:
    if path not in cache:
        seen: dict[str, int] = {}
        found: set[str] = set()
        text = path.read_text(encoding="utf-8")
        fenced = False
        for line in text.splitlines():
            if FENCE.match(line):
                fenced = not fenced
                continue
            if fenced:
                continue
            found.update(HTML_ANCHOR.findall(line))
            match = HEADING.match(line)
            if match:
                base = slug(match.group(2))
                count = seen.get(base, 0)
                seen[base] = count + 1
                found.add(base if count == 0 else f"{base}-{count}")
        cache[path] = found
    return cache[path]


def links(path: Path) -> list[tuple[int, str]]:
    found: list[tuple[int, str]] = []
    for number, line in prose_lines(path.read_text(encoding="utf-8")):
        found += [(number, m) for m in LINK.findall(line)]
        found += [(number, m) for m in HTML_SRC.findall(line)]
    return found


def check_relative(source: Path, target: str, cache: dict[Path, set[str]]) -> str | None:
    """Why ``target`` (a link in ``source``) is broken, or None."""
    file_part, _, anchor = target.partition("#")
    resolved = source if not file_part else (source.parent / unquote(file_part)).resolve()
    if not resolved.exists():
        return f"no such file: {file_part}"
    if anchor and resolved.suffix == ".md" and unquote(anchor).lower() not in anchors(resolved, cache):
        return f"no heading for #{anchor} in {resolved.relative_to(ROOT)}"
    return None


def check_external(url: str, timeout: float) -> str | None:
    headers = {"User-Agent": "pleed-docs-link-check"}
    for method in ("HEAD", "GET"):
        try:
            request = urllib.request.Request(url, method=method, headers=headers)
            with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 (http(s) only)
                if response.status < 400:
                    return None
        except urllib.error.HTTPError as exc:
            if method == "GET":
                return f"HTTP {exc.code}"
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            if method == "GET":
                return f"{type(exc).__name__}: {getattr(exc, 'reason', exc)}"
    return "no answer"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--external", action="store_true", help="also try http(s) links (report only)")
    parser.add_argument("--timeout", type=float, default=10.0, help="seconds per external request")
    args = parser.parse_args(argv)

    cache: dict[Path, set[str]] = {}
    broken = 0
    checked = 0
    external: dict[str, list[str]] = {}
    for doc in documents():
        for number, target in links(doc):
            where = f"{doc.relative_to(ROOT)}:{number}"
            if re.match(r"^[a-z][a-z0-9+.-]*:", target, re.IGNORECASE):
                if target.lower().startswith(("http://", "https://")):
                    external.setdefault(target, []).append(where)
                continue  # mailto:, chrome:// and the like are not checked
            checked += 1
            problem = check_relative(doc, target, cache)
            if problem:
                broken += 1
                print(f"BROKEN  {where}: {target} ({problem})")
    print(f"relative links: {checked} checked, {broken} broken")

    if args.external:
        failed = 0
        for url, places in sorted(external.items()):
            problem = check_external(url, args.timeout)
            if problem:
                failed += 1
                print(f"WARN    {url} ({problem}), used in {', '.join(places)}")
        print(f"external links: {len(external)} checked, {failed} not reachable (report only)")
    else:
        print(f"external links: {len(external)} found, not checked (use --external)")
    return 1 if broken else 0


if __name__ == "__main__":
    sys.exit(main())
