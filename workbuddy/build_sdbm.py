#!/usr/bin/env python3
"""Build the WorkBuddy sdbm skill package from the two fixed DBM source volumes.

Offline only. Standard library only. The production CLI always verifies the
C03 source digests; tests may call ``build`` with synthetic source specs.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import json
import os
import platform
import re
import shutil
import stat
import sys
import unicodedata
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterator, List, Sequence, Tuple
from urllib.parse import unquote, urlparse


PRODUCT_ID = "sdbm-assistant"
PRODUCT_VERSION = "0.2.0"
CONTRACT_REVISION = "r2.1"
HOST_TARGET = "WorkBuddy 5.13.2 个人体验版"
SKILL_NAME = "sdbm"
SOURCE_COMMIT = "819eb7de7b897d2ea9c0216203883ffd110a9e66"
SOURCE_REVISION = "V1.3"

METHODOLOGY_FILENAME = "DBM方法论-V1.3修订稿-企业业务建模与经营持续改善.md"
HANDBOOK_FILENAME = "DBM专属工作手册-V1.3修订稿-企业业务建模与经营持续改善.md"
METHODOLOGY_SHA256 = "b37f1dc2b57529ac59aafe77b665cc268fd4e2b3bb972600c66ed94f684e7700"
HANDBOOK_SHA256 = "42dc5c9b640beae1c5954c34edb041528691295c7de4997fc585cf93d8404744"

PACKAGE_ROOT = "sdbm"
ZIP_NAME = f"sdbm-{PRODUCT_VERSION}.zip"
MANIFEST_NAME = "sdbm-manifest.json"
ENTRY_PATH = "SKILL.md"
INDEX_PATH = "references/index.md"
METHODOLOGY_OUTPUT = "references/dbm-methodology.md"
HANDBOOK_OUTPUT = "references/dbm-handbook.md"
EXPECTED_PACKAGE_FILES = {
    ENTRY_PATH,
    INDEX_PATH,
    METHODOLOGY_OUTPUT,
    HANDBOOK_OUTPUT,
}
REQUIRED_ANCHORS = {
    "M": {f"s{index}" for index in range(1, 9)},
    "H": {f"s{index}" for index in range(1, 13)},
}


class BuildError(Exception):
    """A build-time validation failure."""


@dataclass(frozen=True)
class SourceSpec:
    source_id: str
    filename: str
    sha256: str
    output_filename: str


PRODUCTION_SOURCES: Tuple[SourceSpec, ...] = (
    SourceSpec("M", METHODOLOGY_FILENAME, METHODOLOGY_SHA256, "dbm-methodology.md"),
    SourceSpec("H", HANDBOOK_FILENAME, HANDBOOK_SHA256, "dbm-handbook.md"),
)


ANCHOR_RE = re.compile(
    r'<a\s+id\s*=\s*(["\'])(.*?)\1\s*>\s*</a>',
    re.IGNORECASE | re.DOTALL,
)
REF_DEF_RE = re.compile(r"^(\s{0,3})\[([^\]]+)\]:\s*(.+?)\s*$")
SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*:")
URL_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")

AUTOLINK_RE = re.compile(
    r"<((?:https?|file|ftp|mailto|tel):[^>\s]+)>", re.IGNORECASE
)
URL_RE = re.compile(
    r"\b(?:https?|file|ftp)://[^\s<>()\[\]{}，。；、（）：|]+", re.IGNORECASE
)
FILE_URL_RE = re.compile(r"file://[^\s<>()\[\]{}，。；、（）：|]+", re.IGNORECASE)
CONTACT_RE = re.compile(r"\b(?:mailto|tel):[^\s<>()\[\]{}，。；、（）：|]+", re.IGNORECASE)
PRIVATE_PATH_RE = re.compile(
    r"(?<![\w:])/(?:Users|home|private|Volumes|tmp|var|opt|srv|mnt|media|root|etc)/"
    r"[^\s<>()\[\]{}，。；、（）：|]+",
    re.IGNORECASE,
)
WIN_PATH_RE = re.compile(
    r"\b[A-Za-z]:[\\/](?:Users|home|private)[\\/][^\s<>()\[\]{}，。；、（）：|]+",
    re.IGNORECASE,
)
HOME_PATH_RE = re.compile(r"(?<![\w])~/[^\s<>()\[\]{}，。；、（）：|]+", re.IGNORECASE)

PRIVATE_FORBIDDEN_RE = re.compile(
    r"(/Users/|/home/|/private/|/Volumes/|/tmp/|/var/|/opt/|/srv/|/mnt/|/media/|/root/|/etc/|"
    r"[A-Za-z]:[\\/](?:Users|home|private)[\\/]|"
    r"file://|~/)",
    re.IGNORECASE,
)
URL_FORBIDDEN_RE = re.compile(r"https?://|mailto:|tel:", re.IGNORECASE)
SCRIPT_RE = re.compile(r"<\s*script\b|javascript\s*:", re.IGNORECASE)


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def nfc(value: str) -> str:
    return unicodedata.normalize("NFC", value)


def anchor_sort_key(anchor: str) -> Tuple[int, int, str]:
    match = re.match(r"^s(\d+)$", anchor)
    if match:
        return (0, int(match.group(1)), anchor)
    return (1, 0, anchor)


def strip_inline_code(line: str) -> str:
    return re.sub(r"(`+).*?\1", "", line)


def iter_fence_aware_lines(text: str) -> Iterator[Tuple[int, str, bool]]:
    """Yield (line number, line, is_code) with fenced blocks and comments marked."""
    in_fence = False
    in_comment = False
    fence_char = ""
    fence_len = 0
    for line_no, line in enumerate(text.splitlines(keepends=True), 1):
        stripped = line.lstrip()
        if in_comment:
            if "-->" in line:
                in_comment = False
            yield line_no, line, True
            continue
        if not in_fence and "<!--" in line:
            after = line.split("<!--", 1)[1]
            if "-->" not in after:
                in_comment = True
            yield line_no, line, True
            continue
        if not in_fence:
            match = re.match(r"^(`{3,}|~{3,})", stripped)
            if match:
                in_fence = True
                fence_char = match.group(1)[0]
                fence_len = len(match.group(1))
                yield line_no, line, True
                continue
        else:
            if stripped.startswith(fence_char * fence_len):
                in_fence = False
            yield line_no, line, True
            continue
        yield line_no, line, False


def extract_anchors(text: str, source_name: str) -> List[str]:
    anchors: List[str] = []
    exact_seen: Dict[str, int] = {}
    nfc_seen: Dict[str, int] = {}
    semantic_seen: Dict[str, int] = {}
    for line_no, line, is_code in iter_fence_aware_lines(text):
        if is_code:
            continue
        for match in ANCHOR_RE.finditer(strip_inline_code(line)):
            anchor = match.group(2)
            if not anchor:
                raise BuildError(f"{source_name}:{line_no}: 空锚点")
            if anchor in exact_seen:
                raise BuildError(
                    f"{source_name}:{line_no}: 重复锚点 {anchor!r}（首次在第 {exact_seen[anchor]} 行）"
                )
            normalized = nfc(anchor)
            if normalized in nfc_seen:
                raise BuildError(
                    f"{source_name}:{line_no}: Unicode 规范化后锚点重复 "
                    f"{anchor!r}（与 {nfc_seen[normalized]!r} 冲突）"
                )
            semantic = nfc(html.unescape(unquote(anchor)))
            if semantic in semantic_seen:
                raise BuildError(
                    f"{source_name}:{line_no}: 语义重复锚点 "
                    f"{anchor!r}（与 {semantic_seen[semantic]!r} 冲突）"
                )
            exact_seen[anchor] = line_no
            nfc_seen[normalized] = line_no
            semantic_seen[semantic] = line_no
            anchors.append(anchor)
    return anchors


def collect_anchor_set(text: str) -> List[str]:
    anchors: List[str] = []
    for _line_no, line, is_code in iter_fence_aware_lines(text):
        if is_code:
            continue
        for match in ANCHOR_RE.finditer(strip_inline_code(line)):
            if match.group(2):
                anchors.append(match.group(2))
    return anchors


def anchor_exists(text: str, anchor: str) -> bool:
    if not anchor:
        return True
    anchors = collect_anchor_set(text)
    if not anchors:
        return False

    def variants(value: str) -> set[str]:
        unquoted = unquote(value)
        escaped = html.unescape(value)
        both = html.unescape(unquoted)
        return {
            value,
            nfc(value),
            unquoted,
            nfc(unquoted),
            escaped,
            nfc(escaped),
            both,
            nfc(both),
        }

    wanted = variants(anchor)
    for candidate in anchors:
        if variants(candidate) & wanted:
            return True
    return False


def find_matching_bracket(text: str, start: int) -> int:
    depth = 0
    index = start
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if char == "[":
            depth += 1
        elif char == "]":
            depth -= 1
            if depth == 0:
                return index
        index += 1
    return -1


def find_matching_paren(text: str, start: int) -> int:
    depth = 0
    index = start
    in_angle = False
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if in_angle:
            if char == ">":
                in_angle = False
        elif char == "<":
            in_angle = True
        elif char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return index
        index += 1
    return -1


def find_angle_end(text: str, start: int) -> int:
    index = start
    while index < len(text):
        if text[index] == "\\":
            index += 2
            continue
        if text[index] == ">":
            return index
        index += 1
    return -1


def parse_destination(inner: str) -> Tuple[str, str]:
    value = inner.strip()
    if value.startswith("<"):
        end = find_angle_end(value, 1)
        if end == -1:
            return value, ""
        target = value[1:end]
        rest = value[end + 1 :].strip()
    else:
        match = re.match(r"(\S+)(.*)$", value, re.DOTALL)
        if not match:
            return value, ""
        target = match.group(1)
        rest = match.group(2).strip()
    title = (" " + rest) if rest else ""
    return target, title


def classify_target(
    target: str, spec: SourceSpec, other_spec: SourceSpec
) -> Tuple[str, SourceSpec | None, str, str, bool]:
    raw = target.strip()
    if not raw:
        return "empty", None, "", raw, False
    if SCHEME_RE.match(raw) or raw.startswith("//"):
        return "external", None, "", raw, True
    path, _sep, anchor = raw.partition("#")
    anchor = anchor.strip()
    if not path:
        return "intra", spec, anchor, raw, False
    normalized = path.replace("\\", "/")
    if normalized.startswith("./"):
        normalized = normalized[2:]
    candidates = {normalized, unquote(normalized)}
    for candidate in candidates:
        if candidate == spec.filename:
            return "intra", spec, anchor, raw, True
        if candidate == other_spec.filename:
            return "cross", other_spec, anchor, raw, True
    return "external", None, anchor, raw, True


def external_name(target: str) -> str:
    raw = target.strip()
    if raw.startswith("<") and raw.endswith(">"):
        raw = raw[1:-1]
    if DRIVE_RE.match(raw):
        path = raw.split("#", 1)[0].split("?", 1)[0]
    elif URL_SCHEME_RE.match(raw):
        path = urlparse(raw).path
    elif SCHEME_RE.match(raw):
        path = ""
    else:
        path = raw.split("#", 1)[0].split("?", 1)[0]
    path = path.replace("\\", "/")
    if path.endswith("/"):
        return ""
    if re.match(r"^/(?:Users|home)/[^/]+/?$", path, re.IGNORECASE):
        return ""
    if re.match(r"^[A-Za-z]:/(?:Users|home)/[^/]+/?$", path, re.IGNORECASE):
        return ""
    name = path.rstrip("/").split("/")[-1]
    name = unquote(name)
    name = re.sub(r'[\x00-\x1f<>"]', "", name).strip()
    if not name or name in {".", ".."}:
        return ""
    return name[:80]


def marker_for_link(text: str, target: str, is_image: bool) -> str:
    name = external_name(target)
    if is_image:
        base = "外部图片未随包，未核实"
    elif (
        URL_SCHEME_RE.match(target)
        or target.lower().startswith(("mailto:", "tel:"))
        or target.startswith("//")
    ):
        base = "外部链接未随包，未核实"
    else:
        base = "外部原件未随包，未核实"
    label = text.strip() or ("外部图片" if is_image else "外部原件")
    return f"{label}（{base}：{name}）" if name else f"{label}（{base}）"


def safe_label(value: str) -> str:
    """Keep a heading readable without preserving a private path or URL."""
    value = FILE_URL_RE.sub("外部原件", value)
    value = URL_RE.sub("外部链接", value)
    value = CONTACT_RE.sub("外部链接", value)
    value = PRIVATE_PATH_RE.sub("外部原件", value)
    value = WIN_PATH_RE.sub("外部原件", value)
    value = HOME_PATH_RE.sub("外部原件", value)
    return value.strip()[:200]


def record_internal(
    changes: List[dict],
    counter: List[int],
    line_no: int,
    section: str,
    category: str,
    original: str,
    new_target: str,
) -> None:
    counter[0] += 1
    changes.append(
        {
            "line": line_no,
            "section": safe_label(section),
            "occurrence": counter[0],
            "category": category,
            "originalTarget": original,
            "newTarget": new_target,
        }
    )


def record_external(
    changes: List[dict],
    counter: List[int],
    line_no: int,
    section: str,
    category: str,
    original: str,
    name: str,
    marker: str,
) -> None:
    counter[0] += 1
    changes.append(
        {
            "line": line_no,
            "section": safe_label(section),
            "occurrence": counter[0],
            "category": category,
            "originalTarget": "外部原件",
            "externalName": name,
            "originalTargetSha256": sha256_bytes(original.encode("utf-8")),
            "newTarget": marker,
        }
    )


def redact_private_paths(
    segment: str,
    line_no: int,
    section: str,
    changes: List[dict],
    counter: List[int],
    counts: Dict[str, int],
) -> str:
    """Remove private absolute paths and external links, including code."""
    if not segment:
        return segment

    def replace(match: re.Match[str]) -> str:
        token = match.group(0)
        name = external_name(token)
        raw = token.strip()
        is_link = bool(
            URL_SCHEME_RE.match(raw) or raw.lower().startswith(("mailto:", "tel:"))
        )
        base = "外部链接未随包，未核实" if is_link else "外部原件未随包，未核实"
        marker = f"{base}：{name}" if name else base
        key = "external-autolink" if is_link else "external-path"
        counts[key] = counts.get(key, 0) + 1
        record_external(
            changes, counter, line_no, section, key, token, name, marker
        )
        return marker

    segment = CONTACT_RE.sub(replace, segment)
    segment = URL_RE.sub(replace, segment)
    segment = FILE_URL_RE.sub(replace, segment)
    segment = PRIVATE_PATH_RE.sub(replace, segment)
    segment = WIN_PATH_RE.sub(replace, segment)
    segment = HOME_PATH_RE.sub(replace, segment)
    return segment


def redact_plain(
    segment: str,
    line_no: int,
    section: str,
    changes: List[dict],
    counter: List[int],
    counts: Dict[str, int],
) -> str:
    if not segment:
        return segment

    def replace(match: re.Match[str]) -> str:
        token = match.group(0)
        raw = token.strip()
        if raw.startswith("<") and raw.endswith(">"):
            raw = raw[1:-1]
        name = external_name(token)
        is_link = bool(
            URL_SCHEME_RE.match(raw) or raw.lower().startswith(("mailto:", "tel:"))
        )
        base = "外部链接未随包，未核实" if is_link else "外部原件未随包，未核实"
        marker = f"{base}：{name}" if name else base
        key = "external-autolink" if is_link else "external-path"
        counts[key] = counts.get(key, 0) + 1
        record_external(
            changes,
            counter,
            line_no,
            section,
            key,
            token,
            name,
            marker,
        )
        return marker

    segment = AUTOLINK_RE.sub(replace, segment)
    segment = URL_RE.sub(replace, segment)
    segment = redact_private_paths(
        segment, line_no, section, changes, counter, counts
    )
    return segment


def find_next_special(text: str, start: int) -> int:
    index = start
    while index < len(text):
        char = text[index]
        if char == "`" or char == "[":
            return index
        if char == "!" and index + 1 < len(text) and text[index + 1] == "[":
            return index
        index += 1
    return len(text)


def transform_line(
    line: str,
    line_no: int,
    section: str,
    spec: SourceSpec,
    other_spec: SourceSpec,
    texts_by_source: Dict[str, str],
    changes: List[dict],
    counts: Dict[str, int],
    counter: List[int],
) -> str:
    output: List[str] = []
    index = 0
    length = len(line)
    while index < length:
        char = line[index]
        if char == "`":
            run_end = index
            while run_end < length and line[run_end] == "`":
                run_end += 1
            run_length = run_end - index
            closing = line.find("`" * run_length, run_end)
            if closing == -1:
                output.append(
                    redact_private_paths(
                        line[index:], line_no, section, changes, counter, counts
                    )
                )
                index = length
            else:
                end = closing + run_length
                output.append(
                    redact_private_paths(
                        line[index:end],
                        line_no,
                        section,
                        changes,
                        counter,
                        counts,
                    )
                )
                index = end
            continue

        is_image = char == "!" and index + 1 < length and line[index + 1] == "["
        if char == "[" or is_image:
            start = index
            bracket_index = index + 1 if is_image else index
            text_end = find_matching_bracket(line, bracket_index)
            if text_end == -1:
                output.append(line[start : bracket_index + 1])
                index = bracket_index + 1
                continue
            after_bracket = text_end + 1
            while after_bracket < length and line[after_bracket] in " \t":
                after_bracket += 1
            if after_bracket >= length or line[after_bracket] != "(":
                output.append(line[start : bracket_index + 1])
                index = bracket_index + 1
                continue
            paren_end = find_matching_paren(line, after_bracket)
            if paren_end == -1:
                output.append(line[start : bracket_index + 1])
                index = bracket_index + 1
                continue

            inner = line[after_bracket + 1 : paren_end]
            target, title = parse_destination(inner)
            category, target_spec, anchor, raw, has_path = classify_target(
                target, spec, other_spec
            )
            if is_image:
                category = "external"
                target_spec = None
            if category == "empty":
                raise BuildError(f"{spec.filename}:{line_no}: 空链接目标")

            if category in {"intra", "cross"}:
                assert target_spec is not None
                key = "intra-book" if category == "intra" else "cross-book"
                counts[key] = counts.get(key, 0) + 1
                if anchor and not anchor_exists(
                    texts_by_source[target_spec.source_id], anchor
                ):
                    raise BuildError(
                        f"{spec.filename}:{line_no}: 链接目标锚点不存在：{safe_label(target)!r}"
                    )
                if not has_path:
                    output.append(line[start : paren_end + 1])
                else:
                    gap = line[text_end + 1 : after_bracket]
                    new_target = (
                        f"{target_spec.output_filename}#{anchor}"
                        if anchor
                        else target_spec.output_filename
                    )
                    output.append(
                        line[start : text_end + 1] + gap + "(" + new_target + title + ")"
                    )
                    record_internal(
                        changes,
                        counter,
                        line_no,
                        section,
                        key,
                        raw,
                        new_target,
                    )
                index = paren_end + 1
                continue

            if category == "external":
                link_text = line[bracket_index + 1 : text_end]
                marker = marker_for_link(link_text, target, is_image)
                name = external_name(target)
                key = "external-image" if is_image else "external-link"
                counts[key] = counts.get(key, 0) + 1
                output.append(marker)
                record_external(
                    changes,
                    counter,
                    line_no,
                    section,
                    key,
                    raw,
                    name,
                    marker,
                )
                index = paren_end + 1
                continue

            raise BuildError(f"{spec.filename}:{line_no}: 无法处理的链接：{safe_label(target)!r}")

        next_special = find_next_special(line, index)
        segment = line[index:next_special]
        output.append(
            redact_plain(segment, line_no, section, changes, counter, counts)
        )
        index = next_special

    return "".join(output)


def transform_reference_definition(
    line: str,
    match: re.Match[str],
    line_no: int,
    section: str,
    spec: SourceSpec,
    other_spec: SourceSpec,
    texts_by_source: Dict[str, str],
    changes: List[dict],
    counts: Dict[str, int],
    counter: List[int],
) -> str:
    indent, label, rest = match.groups()
    target, title = parse_destination(rest)
    category, target_spec, anchor, raw, _has_path = classify_target(
        target, spec, other_spec
    )
    if category == "empty":
        raise BuildError(f"{spec.filename}:{line_no}: 空引用定义目标")
    if category in {"intra", "cross"}:
        assert target_spec is not None
        key = "reference-intra" if category == "intra" else "reference-cross"
        counts[key] = counts.get(key, 0) + 1
        if anchor and not anchor_exists(texts_by_source[target_spec.source_id], anchor):
            raise BuildError(
                f"{spec.filename}:{line_no}: 引用定义锚点不存在：{safe_label(target)!r}"
            )
        new_target = (
            f"{target_spec.output_filename}#{anchor}"
            if anchor
            else target_spec.output_filename
        )
        if new_target != raw:
            record_internal(
                changes, counter, line_no, section, key, raw, new_target
            )
        return f"{indent}[{label}]: {new_target}{title}"
    if category == "external":
        key = "reference-external"
        counts[key] = counts.get(key, 0) + 1
        name = external_name(target)
        marker = f"外部原件未随包，未核实：{name}" if name else "外部原件未随包，未核实"
        record_external(
            changes, counter, line_no, section, key, raw, name, marker
        )
        return f"{indent}<!-- {marker} -->"
    raise BuildError(f"{spec.filename}:{line_no}: 无法处理的引用定义：{safe_label(target)!r}")


def transform_markdown(
    text: str,
    spec: SourceSpec,
    other_spec: SourceSpec,
    texts_by_source: Dict[str, str],
) -> Tuple[str, List[dict], Dict[str, int]]:
    output: List[str] = []
    changes: List[dict] = []
    counts: Dict[str, int] = {}
    counter = [0]
    in_fence = False
    fence_char = ""
    fence_len = 0
    section = ""

    for line_no, line, is_code in iter_fence_aware_lines(text):
        if is_code:
            output.append(
                redact_private_paths(
                    line, line_no, section, changes, counter, counts
                )
            )
            continue
        if re.match(r"^\s{0,3}#{1,6}\s+", line):
            section = safe_label(line.strip())
        match = REF_DEF_RE.match(line)
        if match and not match.group(2).startswith("^") and match.group(2) != "//":
            transformed = transform_reference_definition(
                line,
                match,
                line_no,
                section,
                spec,
                other_spec,
                texts_by_source,
                changes,
                counts,
                counter,
            )
            if not transformed.endswith(("\n", "\r")):
                transformed += line[len(line.rstrip("\r\n")) :]
            output.append(transformed)
            continue
        output.append(
            transform_line(
                line,
                line_no,
                section,
                spec,
                other_spec,
                texts_by_source,
                changes,
                counts,
                counter,
            )
        )

    return "".join(output), changes, counts


def strip_code(text: str) -> str:
    kept: List[str] = []
    for _line_no, line, is_code in iter_fence_aware_lines(text):
        if is_code:
            continue
        kept.append(strip_inline_code(line))
    return "".join(kept)


def iter_markdown_links(text: str) -> Iterator[Tuple[int, str, bool, bool]]:
    """Yield (line, target, is_image, is_reference_definition)."""
    for line_no, line, is_code in iter_fence_aware_lines(text):
        if is_code:
            continue
        match = REF_DEF_RE.match(line)
        if match and not match.group(2).startswith("^") and match.group(2) != "//":
            target, _title = parse_destination(match.group(3))
            yield line_no, target, False, True
            continue
        index = 0
        length = len(line)
        while index < length:
            char = line[index]
            if char == "`":
                run_end = index
                while run_end < length and line[run_end] == "`":
                    run_end += 1
                run_length = run_end - index
                closing = line.find("`" * run_length, run_end)
                if closing == -1:
                    index = length
                else:
                    index = closing + run_length
                continue
            is_image = char == "!" and index + 1 < length and line[index + 1] == "["
            if char == "[" or is_image:
                bracket_index = index + 1 if is_image else index
                text_end = find_matching_bracket(line, bracket_index)
                if text_end != -1:
                    after_bracket = text_end + 1
                    while after_bracket < length and line[after_bracket] in " \t":
                        after_bracket += 1
                    if after_bracket < length and line[after_bracket] == "(":
                        paren_end = find_matching_paren(line, after_bracket)
                        if paren_end != -1:
                            target, _title = parse_destination(
                                line[after_bracket + 1 : paren_end]
                            )
                            yield line_no, target, is_image, False
                            index = paren_end + 1
                            continue
                index = bracket_index + 1
                continue
            index += 1


def validate_markdown_links(text: str, rel_path: str, root: Path) -> None:
    for line_no, target, is_image, _is_reference in iter_markdown_links(text):
        if is_image:
            raise BuildError(f"{rel_path}:{line_no}: 包内不允许图片链接")
        if not target.strip():
            raise BuildError(f"{rel_path}:{line_no}: 空链接目标")
        raw = target.strip()
        if raw.startswith("<") and raw.endswith(">"):
            raw = raw[1:-1]
        if raw.startswith("#"):
            anchor = raw[1:].strip()
            if anchor and not anchor_exists(text, anchor):
                raise BuildError(f"{rel_path}:{line_no}: 锚点不存在：{safe_label(anchor)!r}")
            continue
        if (
            SCHEME_RE.match(raw)
            or raw.startswith("//")
            or raw.startswith("/")
            or raw.startswith("\\\\")
            or raw.startswith("~")
        ):
            raise BuildError(f"{rel_path}:{line_no}: 包外可点击链接")
        path, _sep, fragment = raw.partition("#")
        fragment = fragment.strip()
        path = path.replace("\\", "/")
        if path.startswith("./"):
            path = path[2:]
        if not path:
            continue
        if path == ".." or path.startswith("../") or "/../" in path:
            raise BuildError(f"{rel_path}:{line_no}: 越界链接")
        resolved = (root / Path(rel_path).parent / path).resolve()
        try:
            resolved.relative_to(root.resolve())
        except ValueError:
            raise BuildError(f"{rel_path}:{line_no}: 越界链接") from None
        if not resolved.is_file():
            raise BuildError(f"{rel_path}:{line_no}: 链接目标文件不存在")
        if fragment and not anchor_exists(resolved.read_text(encoding="utf-8"), fragment):
            raise BuildError(f"{rel_path}:{line_no}: 跨文件锚点不存在：{safe_label(fragment)!r}")


def check_forbidden_text(text: str, rel_path: str) -> None:
    match = PRIVATE_FORBIDDEN_RE.search(text)
    if match:
        raise BuildError(f"{rel_path}: 包内仍含本机绝对路径：{match.group(0)!r}")
    visible = strip_code(text)
    match = URL_FORBIDDEN_RE.search(visible)
    if match:
        raise BuildError(f"{rel_path}: 包内仍含外部链接：{match.group(0)!r}")
    match = SCRIPT_RE.search(visible)
    if match:
        raise BuildError(f"{rel_path}: 包内不允许脚本或 javascript 链接")


def validate_package(root: Path) -> None:
    if not root.is_dir():
        raise BuildError("包根目录不存在")
    actual = set()
    for path in root.rglob("*"):
        rel = path.relative_to(root).as_posix()
        if path.is_symlink():
            raise BuildError(f"包内不允许软链接：{rel}")
        if path.is_dir():
            if rel != "references":
                raise BuildError(f"包内出现未声明目录：{rel}")
            continue
        if not path.is_file():
            raise BuildError(f"包内出现非普通文件：{rel}")
        actual.add(rel)
    if actual != EXPECTED_PACKAGE_FILES:
        missing = sorted(EXPECTED_PACKAGE_FILES - actual)
        extra = sorted(actual - EXPECTED_PACKAGE_FILES)
        raise BuildError(
            "包内文件集合不符："
            + (f"缺少 {missing}" if missing else "")
            + ("；" if missing and extra else "")
            + (f"多出 {extra}" if extra else "")
        )

    for rel in sorted(actual):
        file_stat = (root / rel).stat()
        mode = stat.S_IMODE(file_stat.st_mode)
        if mode != 0o644:
            raise BuildError(f"包内文件权限不是 0644：{rel}")
        if file_stat.st_nlink != 1:
            raise BuildError(f"包内文件硬链接数异常：{rel}")

    entry = (root / ENTRY_PATH).read_text(encoding="utf-8")
    if (
        not entry.startswith("---\n")
        or "\nname: sdbm\n" not in entry
        or "\ndescription:" not in entry
    ):
        raise BuildError("技能入口缺少 name: sdbm 或 description")

    for rel in sorted(actual):
        text = (root / rel).read_text(encoding="utf-8")
        validate_markdown_links(text, rel, root)
        check_forbidden_text(text, rel)


def write_file(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with open(path, "xb") as handle:
        handle.write(data)
    os.chmod(path, 0o644)


def make_zip(zip_path: Path, files: Sequence[dict]) -> None:
    with zipfile.ZipFile(
        zip_path, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=9
    ) as archive:
        for item in sorted(files, key=lambda entry: entry["path"].encode("utf-8")):
            archive_path = f"{PACKAGE_ROOT}/{item['path']}"
            info = zipfile.ZipInfo(archive_path, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.create_system = 3
            info.external_attr = 0o644 << 16
            archive.writestr(info, item["_data"])


def verify_zip(zip_path: Path, files: Sequence[dict]) -> None:
    expected = {
        f"{PACKAGE_ROOT}/{item['path']}": item["sha256"] for item in files
    }
    with zipfile.ZipFile(zip_path, "r") as archive:
        names = archive.namelist()
        if len(names) != len(set(names)):
            raise BuildError("ZIP 内有重复条目")
        if set(names) != set(expected):
            raise BuildError("ZIP 文件集合与包内清单不一致")
        for info in archive.infolist():
            name = info.filename
            if name.startswith("/") or ".." in name.split("/") or "\\" in name:
                raise BuildError(f"ZIP 条目路径非法：{name}")
            data = archive.read(info)
            if sha256_bytes(data) != expected[name]:
                raise BuildError(f"ZIP 条目摘要不符：{name}")


def content_digest(files: Sequence[dict], prefix: str = "") -> str:
    lines = []
    for item in sorted(files, key=lambda entry: entry["path"].encode("utf-8")):
        path = item["path"]
        if prefix:
            if not path.startswith(prefix):
                continue
            path = path[len(prefix) :]
        lines.append(f"{path}\t{item['bytes']}\t{item['sha256']}\n")
    return sha256_bytes("".join(lines).encode("utf-8"))


def read_source(
    source_dir: Path, spec: SourceSpec
) -> Tuple[str, bytes, str, List[str]]:
    source_root = source_dir.resolve()
    matches = [
        entry
        for entry in source_dir.iterdir()
        if nfc(entry.name) == nfc(spec.filename)
    ]
    if len(matches) != 1:
        if not matches:
            raise BuildError(f"缺少源文件：{spec.filename}")
        raise BuildError(f"源文件名歧义：{spec.filename}")
    path = matches[0]
    if not path.is_file():
        raise BuildError(f"缺少源文件：{spec.filename}")
    resolved = path.resolve()
    try:
        resolved.relative_to(source_root)
    except ValueError:
        raise BuildError(f"源文件越界或软链接指向目录外：{spec.filename}") from None
    raw = path.read_bytes()
    digest = sha256_bytes(raw)
    if digest != spec.sha256:
        raise BuildError(
            f"源摘要不符：{spec.source_id} 期望 {spec.sha256}，实际 {digest}"
        )
    try:
        text = raw.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise BuildError(f"源文件不是 UTF-8：{spec.filename}（{exc.reason}）") from None
    anchors = extract_anchors(text, spec.filename)
    return text, raw, digest, anchors


def validate_source_specs(sources: Sequence[SourceSpec]) -> None:
    expected = {
        ("M", METHODOLOGY_FILENAME, "dbm-methodology.md"),
        ("H", HANDBOOK_FILENAME, "dbm-handbook.md"),
    }
    for spec in sources:
        if (spec.source_id, spec.filename, spec.output_filename) not in expected:
            raise BuildError("源规格的标识、文件名或输出名不符")


def build(
    source_dir: Path,
    output_dir: Path,
    sources: Sequence[SourceSpec] = PRODUCTION_SOURCES,
) -> dict:
    source_dir = Path(source_dir)
    output_dir = Path(output_dir)
    if len(sources) != 2:
        raise BuildError("必须恰好提供两册源规格")
    validate_source_specs(sources)
    spec_m, spec_h = sources
    if spec_m.source_id != "M" or spec_h.source_id != "H":
        raise BuildError("源规格必须按 M、H 顺序")
    if not source_dir.is_dir():
        raise BuildError("源目录不存在")
    if os.path.lexists(output_dir):
        raise BuildError("输出位置已存在，拒绝覆盖")
    source_resolved = source_dir.resolve()
    output_resolved = output_dir.resolve()
    if (
        output_resolved == source_resolved
        or source_resolved in output_resolved.parents
        or output_resolved in source_resolved.parents
    ):
        raise BuildError("输出位置不能与源目录重叠")

    text_m, _raw_m, digest_m, anchors_m = read_source(source_dir, spec_m)
    text_h, _raw_h, digest_h, anchors_h = read_source(source_dir, spec_h)
    missing_m = REQUIRED_ANCHORS["M"] - set(anchors_m)
    missing_h = REQUIRED_ANCHORS["H"] - set(anchors_h)
    if missing_m:
        raise BuildError(
            "方法论缺少必需锚点："
            + "、".join(sorted(missing_m, key=anchor_sort_key))
        )
    if missing_h:
        raise BuildError(
            "手册缺少必需锚点："
            + "、".join(sorted(missing_h, key=anchor_sort_key))
        )
    texts_by_source = {"M": text_m, "H": text_h}

    transformed_m, changes_m, counts_m = transform_markdown(
        text_m, spec_m, spec_h, texts_by_source
    )
    transformed_h, changes_h, counts_h = transform_markdown(
        text_h, spec_h, spec_m, texts_by_source
    )

    if collect_anchor_set(transformed_m) != anchors_m:
        raise BuildError("方法论变换后锚点集合发生变化")
    if collect_anchor_set(transformed_h) != anchors_h:
        raise BuildError("手册变换后锚点集合发生变化")

    skill_entry = Path(__file__).resolve().parent / "skill" / "SKILL.md"
    skill_index = Path(__file__).resolve().parent / "skill" / "references" / "index.md"
    if not skill_entry.is_file() or not skill_index.is_file():
        raise BuildError("缺少技能入口或导航源文件")

    package_files: List[dict] = []

    def add_file(path: str, data: bytes, role: str, owner: str) -> None:
        package_files.append(
            {
                "path": path,
                "role": role,
                "ownerSpec": owner,
                "bytes": len(data),
                "sha256": sha256_bytes(data),
                "_data": data,
            }
        )

    add_file(ENTRY_PATH, skill_entry.read_bytes(), "skill-entry", "SDBM-03")
    add_file(INDEX_PATH, skill_index.read_bytes(), "navigation", "SDBM-02")
    add_file(
        METHODOLOGY_OUTPUT,
        transformed_m.encode("utf-8"),
        "reference-methodology",
        "SDBM-02",
    )
    add_file(
        HANDBOOK_OUTPUT,
        transformed_h.encode("utf-8"),
        "reference-handbook",
        "SDBM-02",
    )

    try:
        output_dir.mkdir(parents=True, exist_ok=False)
    except OSError as exc:
        raise BuildError(f"无法创建输出位置（{type(exc).__name__}）") from None

    try:
        package_root = output_dir / PACKAGE_ROOT
        for item in package_files:
            write_file(package_root / item["path"], item["_data"])
        validate_package(package_root)

        zip_path = output_dir / ZIP_NAME
        make_zip(zip_path, package_files)
        verify_zip(zip_path, package_files)

        zip_sha = sha256_file(zip_path)
        files_manifest = [
            {key: value for key, value in item.items() if key != "_data"}
            for item in package_files
        ]
        files_manifest.sort(key=lambda item: item["path"].encode("utf-8"))
        content = content_digest(files_manifest)
        reference_files = [
            item
            for item in files_manifest
            if item["path"] in {METHODOLOGY_OUTPUT, HANDBOOK_OUTPUT}
        ]
        reference = content_digest(reference_files, prefix="references/")
        guidance = sha256_bytes(skill_entry.read_bytes())
        navigation = sha256_bytes(skill_index.read_bytes())
        input_digest = sha256_bytes(
            f"M\t{digest_m}\nH\t{digest_h}\n".encode("utf-8")
        )

        source_records = []
        for spec, _text, raw_digest, anchors, changes, counts in (
            (spec_m, text_m, digest_m, anchors_m, changes_m, counts_m),
            (spec_h, text_h, digest_h, anchors_h, changes_h, counts_h),
        ):
            distributed_path = (
                METHODOLOGY_OUTPUT if spec.source_id == "M" else HANDBOOK_OUTPUT
            )
            distributed = next(
                item for item in package_files if item["path"] == distributed_path
            )
            source_records.append(
                {
                    "sourceId": spec.source_id,
                    "revision": SOURCE_REVISION,
                    "sourceCommit": SOURCE_COMMIT,
                    "sourcePath": spec.filename,
                    "sourceSha256": raw_digest,
                    "distributedPath": distributed_path,
                    "distributedSha256": distributed["sha256"],
                    "anchors": sorted(anchors, key=anchor_sort_key),
                    "linkChanges": changes,
                    "linkCounts": counts,
                }
            )

        manifest = {
            "productId": PRODUCT_ID,
            "productVersion": PRODUCT_VERSION,
            "contractRevision": CONTRACT_REVISION,
            "hostTarget": HOST_TARGET,
            "sourceRevision": SOURCE_COMMIT,
            "inputDigest": input_digest,
            "skillName": SKILL_NAME,
            "packageRoot": PACKAGE_ROOT,
            "files": files_manifest,
            "zip": {
                "path": ZIP_NAME,
                "sha256": zip_sha,
                "bytes": zip_path.stat().st_size,
                "entries": len(package_files),
            },
            "contentDigest": content,
            "referenceDigest": reference,
            "guidanceDigest": guidance,
            "navigationDigest": navigation,
            "comparisonDigest": content,
            "comparisonNote": "WorkBuddy 单候选；comparisonDigest 与 contentDigest 相同。",
            "buildEnvironment": {
                "builder": "workbuddy/build_sdbm.py",
                "pythonVersion": platform.python_version(),
                "platform": platform.platform(),
            },
            "sources": source_records,
            "validation": {
                "sourceDigests": "matched",
                "anchors": "resolved",
                "packageLinks": "resolved",
                "forbiddenPaths": "none",
                "scripts": "none",
            },
            "notes": [
                "外部原件只保留可读文件名和缺件标识，未随包、未核实。",
                "本清单位于包外，避免自引用摘要。",
            ],
        }
        write_file(
            output_dir / MANIFEST_NAME,
            (json.dumps(manifest, ensure_ascii=False, indent=2) + "\n").encode(
                "utf-8"
            ),
        )
    except Exception:
        shutil.rmtree(output_dir, ignore_errors=True)
        raise

    return {
        "outputDir": output_dir,
        "zipSha256": zip_sha,
        "contentDigest": content,
        "referenceDigest": reference,
        "guidanceDigest": guidance,
        "navigationDigest": navigation,
        "files": len(package_files),
    }


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="从 C03 固定的 DBM 两册构建 WorkBuddy sdbm 技能包。"
    )
    parser.add_argument("--source-dir", required=True, help="两册源文件所在目录")
    parser.add_argument("--output", required=True, help="全新输出位置（必须不存在）")
    args = parser.parse_args(argv)

    try:
        summary = build(Path(args.source_dir), Path(args.output))
    except BuildError as exc:
        print(f"错误：{exc}", file=sys.stderr)
        return 2
    except OSError as exc:
        print(f"错误：文件操作失败（{type(exc).__name__}）", file=sys.stderr)
        return 2
    except Exception as exc:  # keep private paths out of build logs
        print(f"错误：构建失败（{type(exc).__name__}）", file=sys.stderr)
        return 2

    print(f"已生成：{PACKAGE_ROOT}/、{ZIP_NAME}、{MANIFEST_NAME}")
    print(f"zipSha256：{summary['zipSha256']}")
    print(f"contentDigest：{summary['contentDigest']}")
    print(f"文件数：{summary['files']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
