# WorkBuddy 个人体验版 0.2.0 工程说明

[使用说明](使用说明.md) · [DBM MCP 0.2.0](../dbm-mcp/README.md) · [0.1.0 专项总结](../Smart-DBM-Assistant-WorkBuddy个人体验版专项总结报告.md) · [开发与验收规范](../docs/开发规范.md#workbuddy)

已在获准的 WorkBuddy 5.13.2 本机环境交付。沿用唯一技能 `sdbm`。静态技能可独立咨询，用户委托查询或维护模型时才需要另行登记本机 DBM MCP。服务、配置和企业资产均不放进技能包。本页列出构建与恢复方法。新版实机范围、独立核验和限制见[0.2.0 工程与验收归档](../docs/WorkBuddy个人版0.2.0工程与验收归档.md)。

| 文件 | 用途 |
| --- | --- |
| [skill/SKILL.md](skill/SKILL.md) | 经营判断、四工具使用范围、授权与分工 |
| [skill/references/index.md](skill/references/index.md) | 保留原十项能力导航，构建后链接到包内两册 |
| [build_sdbm.py](build_sdbm.py) | 核验原件、转换链接、检查内容，生成目录、ZIP 和清单 |
| [test_build_sdbm.py](test_build_sdbm.py) | 使用合成两册，覆盖重复构建、旧版冲突、锚点、路径和文件边界 |

## 离线自测与构建

在仓库根目录运行。Python 3.9.6 与标准库只用于构建、自测。以下测试不安装插件，不运行服务，也不验证模型行为。

```sh
python3 -B -m unittest discover -s workbuddy -p 'test_*.py' -v
```

仓库不提供两册正文。源目录须有 [C03 指定的 V1.3 原件](../docs/engineering/final/02-公共工程契约.md#c03)，文件名与 SHA-256 均须匹配。不要直接安装源码 `skill/`，其中缺少两册目标文件。

有权处理原件的本机操作者应将 `DBM_SOURCE_DIR` 指向两册所在目录，`SDBM_OUTPUT_DIR` 指向仓外尚不存在的私有输出目录。输入与输出不能重叠，不能复用旧版输出目录。

```sh
umask 077
python3 -B workbuddy/build_sdbm.py \
  --source-dir "${DBM_SOURCE_DIR:?请指定两册源目录}" \
  --output "${SDBM_OUTPUT_DIR:?请指定全新输出目录}"
```

构建器保留册内锚点和跨册引用语义，将包外原件引用换成不可点击的缺件说明。输出结构如下。

```text
sdbm/
  SKILL.md
  references/
    index.md
    dbm-methodology.md
    dbm-handbook.md
sdbm-0.2.0.zip
sdbm-manifest.json
```

只有 `sdbm/` 内四个 Markdown 文件属于技能。清单和 ZIP 留在包外。核对 `productVersion`、ZIP 摘要及逐文件摘要。`contentDigest` 覆盖四个文件，`referenceDigest` 覆盖两册，`navigationDigest` 对应导航，`guidanceDigest` 对应入口。`comparisonDigest` 沿用内容摘要，不代表完成了对照。同一构建环境、相同输入应生成相同 ZIP 和清单，清单含构建环境信息。

## 安装目标与旧版冲突

- **技能**。按安装授权核对候选清单、ZIP 和展开目录，将完整的 `sdbm/` 放到 WorkBuddy 当前用户技能目录下，同一时间只保留一个有效的 `sdbm`。不改动 `aurora-decisions` 或其他技能。
- **已有 0.1.0**。同名路径已存在时先停下，核实版本、归属、内容和开关状态。获准替换后，将原目录完整保留在宿主扫描范围之外，并保留原版清单与安装材料。确认目标空缺后才放入新版。不向旧目录叠加文件，不将两个版本改名并存。发现用户修改或归属不明时保留原状。
- **模型服务**。仅在获准使用模型时，按[创建与启动](../dbm-mcp/README.md#创建与启动)单独部署。为新企业在插件和仓库外初始化专属空白空间，不导入测试记录。已有企业空间先核实权威副本，勿重新初始化。向宿主登记一项 stdio 服务，命令指向 Node 24，参数为服务包内 `src/formal.ts` 的绝对路径。绑定 `DBM_MCP_ROOT`、`DBM_MCP_SPACE_ID`，只应列出四工具。不要登记合成入口 `src/server.ts` 或维护命令。未另行授权时不修改宿主配置。

## 撤出与回退

停止新请求，核实在途写入和结果未知的请求。按[维护说明](../dbm-mcp/README.md#本机维护)处理撤权及获准备份。撤权返回 `SPACE_BUSY` 表示未生效，须先核实占用情况再重试。按变更范围停止新服务、撤下本次新增登记，或恢复原有登记。保留企业目录、历史、备份和导出材料，回退技能不回滚经营资产。

核对新版实件和归属，获准后完整移出并留存。确认目标空缺，再将留存的 0.1.0 原目录放回原位，复核原摘要、开关状态与唯一入口。原件缺失或目标冲突时不覆盖。旧版只提供咨询。撤出不清除宿主历史会话，也不自动变更其他设备。
