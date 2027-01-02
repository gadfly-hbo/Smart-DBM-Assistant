# WorkBuddy 个人体验版 0.1.0 工程说明

[使用说明](使用说明.md) · [专项总结](../Smart-DBM-Assistant-WorkBuddy个人体验版专项总结报告.md) · [开发与验收规范](../docs/开发规范.md#workbuddy)

本目录保存交付版源码。技能为静态 Markdown，运行时不需要 Python、数据库或常驻服务。Python 只用于离线构建和自测。

| 文件 | 用途 |
| --- | --- |
| [skill/SKILL.md](skill/SKILL.md) | 唯一入口 `sdbm`，限定经营分析和改善建议 |
| [skill/references/index.md](skill/references/index.md) | 十项能力导航，链接在构建后指向包内两册 |
| [build_sdbm.py](build_sdbm.py) | 核验原件、转换链接、检查包内容，生成目录、ZIP 和清单 |
| [test_build_sdbm.py](test_build_sdbm.py) | 合成两册及构建反例，无需真实资料或 WorkBuddy |

## 在仓库根目录运行离线测试

交付时使用 Python 3.9.6 和标准库。以下命令不会安装插件。

```sh
python3 -B -m unittest discover -s workbuddy -p 'test_*.py' -v
```

合成测试覆盖重复构建、错源、缺少或重复的锚点、链接与路径处理、额外文件及输出目录冲突。测试中的人名路径和示例网址均为虚构数据。

## 使用获准的两册构建

仓库不提供两册正文。源目录须有 [C03 指定的 V1.3 原件](../docs/engineering/final/02-公共工程契约.md#c03)，文件名与 SHA-256 均须匹配。不要直接安装 `skill/`，其中的导航在源码状态下缺少两册目标文件。

在有权处理原件的本机，将 `DBM_SOURCE_DIR` 指向两册所在目录，`SDBM_OUTPUT_DIR` 指向仓外尚不存在的私有输出目录。输入与输出不能重叠。

```sh
umask 077
python3 -B workbuddy/build_sdbm.py \
  --source-dir "${DBM_SOURCE_DIR:?请指定两册源目录}" \
  --output "${SDBM_OUTPUT_DIR:?请指定全新输出目录}"
```

构建器保留册内锚点和跨册引用语义，将包外原件引用换成不可点击的缺件说明。输出如下。

```text
sdbm/
  SKILL.md
  references/
    index.md
    dbm-methodology.md
    dbm-handbook.md
sdbm-0.1.0.zip
sdbm-manifest.json
```

仅 `sdbm/` 内四个文件属于技能。清单和 ZIP 留在包外。清单的 `contentDigest` 覆盖四个文件，`referenceDigest` 覆盖两册，`navigationDigest` 单列导航，`guidanceDigest` 对应入口。此版本没有普通资料对照目录，`comparisonDigest` 沿用内容摘要，不代表完成了对照。

## 安装与恢复边界

本次采用 WorkBuddy 5.13.2 本地技能目录方式。构建命令不写入宿主。安装前按独立核准记录核对 ZIP、展开目录和各文件摘要。目标为用户技能目录下的 `sdbm`，同名目录已存在时停止，不覆盖。

本轮验证过移出整个技能目录再放回原位。恢复前需确认归属、内容和目标空缺。保留其他技能及宿主设置，尤其是 `aurora-decisions`。本机撤出不会清除历史对话。未验证市场分发、其他版本或跨设备行为。
