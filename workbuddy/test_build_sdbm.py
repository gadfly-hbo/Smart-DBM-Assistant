#!/usr/bin/env python3
"""Synthetic-input tests for workbuddy/build_sdbm.py."""

from __future__ import annotations

from contextlib import redirect_stdout
import io
import json
import re
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import zipfile
from pathlib import Path

TEST_DIR = Path(__file__).resolve().parent
if str(TEST_DIR) not in sys.path:
    sys.path.insert(0, str(TEST_DIR))

import build_sdbm as b  # noqa: E402


METHODOLOGY = """# DBM方法论（合成测试）

<a id="s1"></a>
## 一、自主认知

教学例：某门店客流下降，先核口径，不直接归因。

<a id="s2"></a>
## 二、业务建模

见[同册建模](#s2)、[手册初访](<DBM专属工作手册-V1.3修订稿-企业业务建模与经营持续改善.md#s1>)。

<a id="s3"></a>
## 三、机会发现

见[手册机会](<DBM专属工作手册-V1.3修订稿-企业业务建模与经营持续改善.md#s3>)。

<a id="s4"></a>
## 四、经营诊断

外部原件见[报表](/Users/someone/Private/报表.xlsx)。

<!-- [注释里的坏链接](#missing) 和 https://example.com/comment -->

```text
[代码里的链接](#not-a-real-anchor)
```

<a id="s5"></a>
## 五、方案、模拟与优化

[带标题的册内链接](#s2 "标题")

[ref-ext]: /Users/someone/外部参考.md

<a id="s6"></a>
## 六、实施

<a id="s7"></a>
## 七、价值验证

<a id="s8"></a>
## 八、经验
"""


HANDBOOK = """# DBM专属工作手册（合成测试）

<a id="s1"></a>
## 一、初访

见[方法论认知](<DBM方法论-V1.3修订稿-企业业务建模与经营持续改善.md#s1>)。

<a id="s2"></a>
## 二、建模

<a id="s3"></a>
## 三、机会

<a id="s4"></a>
## 四、明确需求

<a id="s5"></a>
## 五、证据

<a id="s6"></a>
## 六、诊断

<a id="s7"></a>
## 七、方案

<a id="s8"></a>
## 八、模拟优化

见[方法论方案](<DBM方法论-V1.3修订稿-企业业务建模与经营持续改善.md#s5>)。

<a id="s9"></a>
## 九、实施

<a id="s10"></a>
## 十、异常

<a id="s11"></a>
## 十一、验值

<a id="s12"></a>
## 十二、复用

[外部URL](https://example.com/private/doc.pdf)

[目录](/Users/someone/)

[主目录](/Users/someone)

<https://example.com/another>

<mailto:test@example.com>

本机路径 /Users/someone/私有.txt 不应随包。

Windows 路径 C:\\Users\\someone\\win.txt 不应随包。

Home 路径 ~/.workbuddy/私有 不应随包。

file:///Users/someone/file.txt 不应随包。

[ref-int]: #s1

见[定义引用][ref-int]。
"""


def write_sources(source_dir: Path, methodology: str = METHODOLOGY, handbook: str = HANDBOOK) -> None:
    source_dir.mkdir(parents=True, exist_ok=True)
    (source_dir / b.METHODOLOGY_FILENAME).write_text(methodology, encoding="utf-8")
    (source_dir / b.HANDBOOK_FILENAME).write_text(handbook, encoding="utf-8")


def make_sources(source_dir: Path):
    return (
        b.SourceSpec(
            "M",
            b.METHODOLOGY_FILENAME,
            b.sha256_file(source_dir / b.METHODOLOGY_FILENAME),
            "dbm-methodology.md",
        ),
        b.SourceSpec(
            "H",
            b.HANDBOOK_FILENAME,
            b.sha256_file(source_dir / b.HANDBOOK_FILENAME),
            "dbm-handbook.md",
        ),
    )


class BuildTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory(dir=TEST_DIR)
        self.root = Path(self.temp.name)
        self.src = self.root / "src"
        self.out = self.root / "out"
        write_sources(self.src)
        self.sources = make_sources(self.src)

    def tearDown(self) -> None:
        self.temp.cleanup()

    def test_normal_build_reproducibility_and_manifest(self) -> None:
        summary = b.build(self.src, self.out, self.sources)
        package = self.out / b.PACKAGE_ROOT
        files = {
            path.relative_to(package).as_posix()
            for path in package.rglob("*")
            if path.is_file()
        }
        self.assertEqual(files, b.EXPECTED_PACKAGE_FILES)
        self.assertTrue((self.out / b.ZIP_NAME).is_file())
        self.assertTrue((self.out / b.MANIFEST_NAME).is_file())
        with zipfile.ZipFile(self.out / b.ZIP_NAME) as archive:
            self.assertEqual(
                set(archive.namelist()),
                {f"{b.PACKAGE_ROOT}/{path}" for path in b.EXPECTED_PACKAGE_FILES},
            )

        manifest = json.loads(
            (self.out / b.MANIFEST_NAME).read_text(encoding="utf-8")
        )
        self.assertEqual(
            manifest["zip"]["sha256"], b.sha256_file(self.out / b.ZIP_NAME)
        )
        self.assertEqual(manifest["contentDigest"], summary["contentDigest"])
        self.assertEqual(manifest["referenceDigest"], summary["referenceDigest"])
        self.assertEqual(manifest["guidanceDigest"], summary["guidanceDigest"])
        self.assertEqual(manifest["navigationDigest"], summary["navigationDigest"])
        self.assertEqual(len(manifest["files"]), 4)
        paths = [item["path"] for item in manifest["files"]]
        self.assertEqual(paths, sorted(paths, key=lambda value: value.encode("utf-8")))

        lines = "".join(
            f"{item['path']}\t{item['bytes']}\t{item['sha256']}\n"
            for item in sorted(
                manifest["files"], key=lambda value: value["path"].encode("utf-8")
            )
        )
        self.assertEqual(
            manifest["contentDigest"], b.sha256_bytes(lines.encode("utf-8"))
        )
        reference_files = [
            item
            for item in manifest["files"]
            if item["path"] in {b.METHODOLOGY_OUTPUT, b.HANDBOOK_OUTPUT}
        ]
        reference_lines = "".join(
            f"{item['path'][len('references/'): ]}\t{item['bytes']}\t{item['sha256']}\n"
            for item in sorted(
                reference_files, key=lambda value: value["path"].encode("utf-8")
            )
        )
        self.assertEqual(
            manifest["referenceDigest"],
            b.sha256_bytes(reference_lines.encode("utf-8")),
        )

        manifest_text = json.dumps(manifest, ensure_ascii=False)
        self.assertNotIn("/Users/", manifest_text)
        self.assertNotIn("C:\\Users", manifest_text)
        self.assertNotIn("example.com", manifest_text)
        self.assertNotIn("mailto:", manifest_text)
        self.assertNotIn("tel:", manifest_text)
        self.assertNotIn("file://", manifest_text)
        self.assertNotIn("~/.workbuddy", manifest_text)

        record_m = next(item for item in manifest["sources"] if item["sourceId"] == "M")
        record_h = next(item for item in manifest["sources"] if item["sourceId"] == "H")
        self.assertEqual(record_m["sourceSha256"], self.sources[0].sha256)
        self.assertEqual(record_h["sourceSha256"], self.sources[1].sha256)
        self.assertEqual(
            record_m["anchors"], [f"s{index}" for index in range(1, 9)]
        )
        self.assertIn("s1", record_m["anchors"])
        self.assertGreaterEqual(record_m["linkCounts"]["cross-book"], 2)
        self.assertGreaterEqual(record_m["linkCounts"]["external-link"], 1)
        self.assertGreaterEqual(record_h["linkCounts"]["cross-book"], 2)
        self.assertGreaterEqual(record_h["linkCounts"]["external-autolink"], 1)
        self.assertGreaterEqual(record_h["linkCounts"]["external-path"], 3)

        methodology = (package / b.METHODOLOGY_OUTPUT).read_text(encoding="utf-8")
        handbook = (package / b.HANDBOOK_OUTPUT).read_text(encoding="utf-8")
        self.assertIn("dbm-handbook.md#s1", methodology)
        self.assertIn("[同册建模](#s2)", methodology)
        self.assertIn('[带标题的册内链接](#s2 "标题")', methodology)
        self.assertIn("报表（外部原件未随包，未核实：报表.xlsx）", methodology)
        self.assertIn(
            "<!-- 外部原件未随包，未核实：外部参考.md -->", methodology
        )
        self.assertIn("[代码里的链接](#not-a-real-anchor)", methodology)
        self.assertIn("[注释里的坏链接](#missing)", methodology)
        self.assertNotIn("https://example.com/comment", methodology)
        self.assertNotIn("/Users/someone", methodology)

        self.assertIn("dbm-methodology.md#s1", handbook)
        self.assertIn("dbm-methodology.md#s5", handbook)
        self.assertIn("外部URL（外部链接未随包，未核实：doc.pdf）", handbook)
        self.assertIn("目录（外部原件未随包，未核实）", handbook)
        self.assertIn("主目录（外部原件未随包，未核实）", handbook)
        self.assertIn("外部链接未随包，未核实：another", handbook)
        self.assertIn("外部原件未随包，未核实：私有.txt", handbook)
        self.assertIn("外部原件未随包，未核实：win.txt", handbook)
        self.assertIn("外部原件未随包，未核实：私有", handbook)
        self.assertIn("[ref-int]: dbm-handbook.md#s1", handbook)
        self.assertNotIn("/Users/someone", handbook)
        self.assertNotIn("C:\\Users", handbook)
        self.assertNotIn("~/.workbuddy", handbook)

        out_again = self.root / "out-again"
        summary_again = b.build(self.src, out_again, self.sources)
        self.assertEqual(summary["zipSha256"], summary_again["zipSha256"])
        self.assertEqual(summary["contentDigest"], summary_again["contentDigest"])

    def test_020_static_entry_and_navigation(self) -> None:
        b.build(self.src, self.out, self.sources)
        manifest = json.loads((self.out / b.MANIFEST_NAME).read_text(encoding="utf-8"))
        self.assertEqual(manifest["productVersion"], "0.2.0")
        self.assertEqual(manifest["zip"]["path"], "sdbm-0.2.0.zip")
        self.assertEqual(manifest["skillName"], "sdbm")
        self.assertEqual([source["revision"] for source in manifest["sources"]], ["V1.3", "V1.3"])
        with zipfile.ZipFile(self.out / manifest["zip"]["path"]) as archive:
            self.assertCountEqual(archive.namelist(), [
                "sdbm/SKILL.md", "sdbm/references/index.md",
                "sdbm/references/dbm-methodology.md", "sdbm/references/dbm-handbook.md",
            ])
            entry = archive.read("sdbm/SKILL.md")
            index = archive.read("sdbm/references/index.md")
        self.assertEqual(b.sha256_bytes(entry), manifest["guidanceDigest"])
        self.assertEqual(b.sha256_bytes(index), manifest["navigationDigest"])
        text = entry.decode("utf-8")
        self.assertIn(manifest["productVersion"], text)
        self.assertEqual(set(re.findall(r"\bdbm_[a-z_]+\b", text)),
                         {"dbm_search", "dbm_read", "dbm_save", "dbm_relations"})
        self.assertEqual(re.findall(r"^\| (\d{2}) \|", index.decode("utf-8"), re.M),
                         [f"{i:02d}" for i in range(1, 11)])

    def test_020_cli_summary_and_identical_manifests(self) -> None:
        # 只替换测试用的源规格。独立的 CLI 拒绝合成原件用例仍走生产入口。
        build = b.build
        result = io.StringIO()
        with patch.object(b, "build", side_effect=lambda src, out: build(src, out, self.sources)):
            with redirect_stdout(result):
                status = b.main(["--source-dir", str(self.src), "--output", str(self.out)])
        self.assertEqual(status, 0)
        self.assertIn("sdbm-0.2.0.zip", result.getvalue())
        self.assertNotIn("sdbm-0.1.0.zip", result.getvalue())
        second = self.root / "second"
        build(self.src, second, self.sources)
        for filename in (b.MANIFEST_NAME, b.ZIP_NAME):
            self.assertEqual((self.out / filename).read_bytes(), (second / filename).read_bytes())

    def test_020_preserves_conflicting_legacy_output(self) -> None:
        legacy = self.out / "sdbm" / "SKILL.md"
        legacy.parent.mkdir(parents=True)
        legacy.write_bytes(b"synthetic-legacy-skill")
        old_zip = self.out / "sdbm-0.1.0.zip"
        old_zip.write_bytes(b"synthetic-legacy-archive")
        with self.assertRaises(b.BuildError):
            b.build(self.src, self.out, self.sources)
        self.assertEqual(legacy.read_bytes(), b"synthetic-legacy-skill")
        self.assertEqual(old_zip.read_bytes(), b"synthetic-legacy-archive")
        self.assertFalse((self.out / "sdbm-0.2.0.zip").exists())

    def test_wrong_digest_rejected(self) -> None:
        bad_src = self.root / "src-bad"
        write_sources(bad_src)
        path = bad_src / b.METHODOLOGY_FILENAME
        path.write_text(path.read_text(encoding="utf-8") + "\n", encoding="utf-8")
        with self.assertRaises(b.BuildError) as context:
            b.build(bad_src, self.out, self.sources)
        self.assertIn("源摘要不符", str(context.exception))
        self.assertFalse(self.out.exists())

    def test_missing_anchor_rejected(self) -> None:
        bad_src = self.root / "src-missing"
        write_sources(bad_src)
        path = bad_src / b.METHODOLOGY_FILENAME
        path.write_text(
            path.read_text(encoding="utf-8") + "\n[坏链接](#missing)\n",
            encoding="utf-8",
        )
        sources = make_sources(bad_src)
        with self.assertRaises(b.BuildError) as context:
            b.build(bad_src, self.out, sources)
        self.assertIn("锚点不存在", str(context.exception))
        self.assertFalse(self.out.exists())

    def test_cross_book_missing_anchor_rejected(self) -> None:
        bad_src = self.root / "src-cross"
        write_sources(bad_src)
        path = bad_src / b.METHODOLOGY_FILENAME
        path.write_text(
            path.read_text(encoding="utf-8")
            + "\n[坏跨册](<DBM专属工作手册-V1.3修订稿-企业业务建模与经营持续改善.md#missing>)\n",
            encoding="utf-8",
        )
        sources = make_sources(bad_src)
        with self.assertRaises(b.BuildError) as context:
            b.build(bad_src, self.out, sources)
        self.assertIn("锚点不存在", str(context.exception))

    def test_duplicate_anchor_rejected(self) -> None:
        bad_src = self.root / "src-duplicate"
        write_sources(bad_src)
        path = bad_src / b.METHODOLOGY_FILENAME
        path.write_text(
            path.read_text(encoding="utf-8") + '\n<a id="s1"></a>\n',
            encoding="utf-8",
        )
        sources = make_sources(bad_src)
        with self.assertRaises(b.BuildError) as context:
            b.build(bad_src, self.out, sources)
        self.assertIn("重复锚点", str(context.exception))

    def test_missing_required_anchor_rejected(self) -> None:
        bad_src = self.root / "src-required"
        write_sources(bad_src)
        path = bad_src / b.METHODOLOGY_FILENAME
        path.write_text(
            path.read_text(encoding="utf-8").replace(
                '<a id="s8"></a>', ""
            ),
            encoding="utf-8",
        )
        sources = make_sources(bad_src)
        with self.assertRaises(b.BuildError) as context:
            b.build(bad_src, self.out, sources)
        self.assertIn("缺少必需锚点", str(context.exception))

    def test_output_conflict_rejected(self) -> None:
        self.out.mkdir()
        sentinel = self.out / "keep.txt"
        sentinel.write_text("keep", encoding="utf-8")
        with self.assertRaises(b.BuildError) as context:
            b.build(self.src, self.out, self.sources)
        self.assertIn("输出位置已存在", str(context.exception))
        self.assertEqual(sentinel.read_text(encoding="utf-8"), "keep")

    def test_output_inside_source_rejected(self) -> None:
        inside = self.src / "out"
        with self.assertRaises(b.BuildError) as context:
            b.build(self.src, inside, self.sources)
        self.assertIn("不能与源目录重叠", str(context.exception))
        self.assertFalse(inside.exists())

    def test_cli_rejects_synthetic_source(self) -> None:
        process = subprocess.run(
            [
                sys.executable,
                str(TEST_DIR / "build_sdbm.py"),
                "--source-dir",
                str(self.src),
                "--output",
                str(self.out),
            ],
            capture_output=True,
            text=True,
        )
        self.assertNotEqual(process.returncode, 0)
        self.assertIn("源摘要不符", process.stderr)
        self.assertFalse(self.out.exists())

    def test_cli_help(self) -> None:
        process = subprocess.run(
            [sys.executable, str(TEST_DIR / "build_sdbm.py"), "--help"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(process.returncode, 0)
        self.assertIn("--source-dir", process.stdout)

    def test_validate_package_rejects_extra_file(self) -> None:
        b.build(self.src, self.out, self.sources)
        package = self.out / b.PACKAGE_ROOT
        (package / "references" / "extra.md").write_text("x", encoding="utf-8")
        with self.assertRaises(b.BuildError) as context:
            b.validate_package(package)
        self.assertIn("文件集合不符", str(context.exception))

    def test_validate_package_rejects_external_link(self) -> None:
        b.build(self.src, self.out, self.sources)
        package = self.out / b.PACKAGE_ROOT
        path = package / b.INDEX_PATH
        path.write_text(
            path.read_text(encoding="utf-8") + "\n[外链](https://example.com)\n",
            encoding="utf-8",
        )
        with self.assertRaises(b.BuildError) as context:
            b.validate_package(package)
        self.assertIn("包外可点击链接", str(context.exception))

    def test_validate_package_rejects_private_path_in_code(self) -> None:
        b.build(self.src, self.out, self.sources)
        package = self.out / b.PACKAGE_ROOT
        path = package / b.INDEX_PATH
        path.write_text(
            path.read_text(encoding="utf-8")
            + "\n```text\n/Users/someone/x\n```\n",
            encoding="utf-8",
        )
        with self.assertRaises(b.BuildError) as context:
            b.validate_package(package)
        self.assertIn("本机绝对路径", str(context.exception))

    def test_code_url_and_mailto_are_marked(self) -> None:
        src = self.root / "src-code-url"
        handbook = HANDBOOK + "\n```text\nhttps://example.com/x\n```\n"
        write_sources(src, handbook=handbook)
        sources = make_sources(src)
        b.build(src, self.out, sources)
        text = (self.out / b.PACKAGE_ROOT / b.HANDBOOK_OUTPUT).read_text(
            encoding="utf-8"
        )
        self.assertNotIn("https://example.com/x", text)
        self.assertIn("外部链接未随包，未核实：x", text)

    def test_source_spec_rejects_wrong_filename(self) -> None:
        bad_sources = (
            b.SourceSpec("M", "../escape.md", "0" * 64, "dbm-methodology.md"),
            self.sources[1],
        )
        with self.assertRaises(b.BuildError) as context:
            b.build(self.src, self.out, bad_sources)
        self.assertIn("源规格", str(context.exception))

    def test_semantic_duplicate_anchor_rejected(self) -> None:
        bad_src = self.root / "src-semantic"
        write_sources(bad_src)
        path = bad_src / b.METHODOLOGY_FILENAME
        path.write_text(
            path.read_text(encoding="utf-8") + '\n<a id="s&#49;"></a>\n',
            encoding="utf-8",
        )
        sources = make_sources(bad_src)
        with self.assertRaises(b.BuildError) as context:
            b.build(bad_src, self.out, sources)
        self.assertIn("语义重复锚点", str(context.exception))


if __name__ == "__main__":
    unittest.main()
