#!/usr/bin/env python3
"""Generate the protocol reading file from the public documentation sources."""

import argparse
from pathlib import Path, PurePosixPath
import posixpath
import re

ROOT = Path(__file__).resolve().parent.parent
ORIGIN = "https://aibrc.io"
PAGES = (
    "docs/00-overview.md",
    "docs/05-cross-protocol.md",
    "TRUST_MODEL.md",
    "docs/02-protocol-model.md",
    "docs/04-smart-covenant.md",
    "docs/01-introduction.md",
    "docs/03-instructions.md",
)
REFERENCE_LINKS = (
    ("06 Indexer guide", "docs/06-indexer-guide.md"),
    ("07 Applications", "docs/07-applications.md"),
    ("08 Extensions", "docs/08-extensions.md"),
    ("Glossary", "docs/glossary.md"),
    ("Wire specification", "spec/AIBRC_PROTOCOL_V0.25.md"),
    ("R1 specification", "spec/covenants/R1.md"),
    ("Test vectors", "vectors/README.md"),
    ("Protocol SDK", "packages/protocol/README.md"),
    ("Reference indexer", "packages/indexer/README.md"),
    ("Merkle proof reference", "merkle/STATE_PROOF_REFERENCE.md"),
    ("R1 source and examples", "reference/r1/README.md"),
)


def page_url(path):
    source = PurePosixPath(path)
    if source.name == "README.md":
        path = "" if source.parent == PurePosixPath(".") else f"{source.parent}/"
    elif source.suffix == ".md":
        path = str(source.with_suffix("")) + "/"
    return ORIGIN + "/" + path


def page_text(path):
    def absolute(match):
        target = match.group(0)
        if re.match(r"^[a-zA-Z][a-zA-Z0-9+.-]*:|^//", target):
            return target
        linked, anchor, fragment = target.partition("#")
        if not linked:
            return page_url(path) + anchor + fragment
        source_dir = posixpath.dirname(path)
        resolved = posixpath.normpath(posixpath.join(source_dir, linked.lstrip("/"))) if not linked.startswith("/") else linked[1:]
        return page_url(resolved) + anchor + fragment

    fence = None
    lines = []
    for line in (ROOT / path).read_text(encoding="utf-8").splitlines(keepends=True):
        marker = re.match(r"^\s*(`{3,}|~{3,})", line)
        if marker:
            token = marker.group(1)
            if fence is None:
                fence = token
            elif token[0] == fence[0] and len(token) >= len(fence):
                fence = None
        elif fence is None:
            line = re.sub(r"(?<=\]\()[^\s)<>]+", absolute, line)
        lines.append(line)
    return "".join(lines).rstrip("\n")


def render():
    index = (ROOT / "llms.txt").read_text(encoding="utf-8").split("\n\n")
    intro = []
    for prefix in (
        "AIBRC balances live at Bitcoin addresses,",
        "AIBRC has no official token.",
        "Agent Key authorization (AIP-0001)",
        "[Agent Key payments and verification]",
        "[Protocol milestones]",
        "To verify a CREATE,",
        "This file describes AiBTC.BOT",
    ):
        matches = [paragraph for paragraph in index if paragraph.startswith(prefix)]
        if len(matches) != 1:
            raise SystemExit(f"llms.txt must contain one paragraph starting with {prefix!r}")
        intro.append(matches[0])
    sections = ["# AIBRC", *intro]
    for path in PAGES:
        sections.append(f"Source: {page_url(path)}\n\n{page_text(path)}")
    proposals = sorted((ROOT / "proposals").glob("AIP-*.md"))
    links = [
        *[f"- [{title}]({page_url(path)})" for title, path in REFERENCE_LINKS],
        "- [Protocol proposals](https://aibrc.io/proposals/)",
        *[f"- [{path.stem}]({page_url(path.relative_to(ROOT).as_posix())})" for path in proposals],
    ]
    sections.append("## Additional protocol references\n\n" + "\n".join(links))
    return ("\n\n".join(sections) + "\n").encode("utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="fail when the committed file is stale")
    args = parser.parse_args()
    path = ROOT / "llms-full.txt"
    expected = render()
    if args.check:
        if not path.is_file() or path.read_bytes() != expected:
            parser.exit(1, "llms-full.txt is stale. Run python3 scripts/generate-llms.py.\n")
    else:
        path.write_bytes(expected)
    print(f"llms-full.txt: {len(expected)} bytes")


if __name__ == "__main__":
    main()
