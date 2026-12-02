# Agent Skills 规范（本地副本）

这是 Agent Skills 开放规范的离线副本，供 SkillTidy 的开发和查阅使用。

- 规范主页：<https://agentskills.io/specification>
- 标准仓库：<https://github.com/agentskills/agentskills>
- 治理：2026-11-04 起捐赠给 Linux 基金会（LF Projects, LLC），技术方向由 TSC 负责，向 Agentic AI Foundation 治理委员会报告
- 许可：**规范文本 Apache-2.0**；除规范以外的文档 CC-BY-4.0
- 抓取时间：见 `MANIFEST.json` 的 `fetchedAt`，每个文件的 sha256 也在里面

内容由 `tools/fetch-agent-skills-spec.js` 直接下载原文（站点每页都有 `.md` 版本），**不要手改**：重跑脚本即可更新。

```bash
node tools/fetch-agent-skills-spec.js           # 下载/更新
node tools/fetch-agent-skills-spec.js --check   # 只对比，不写盘
```

## 文件

| 文件 | 内容 |
|---|---|
| `specification.md` | **规范正文**：目录结构、frontmatter 六个字段、正文字数建议、`scripts/ references/ assets/` 约定、渐进披露、文件引用、校验 |
| `home.md` | 规范是什么、解决什么问题 |
| `clients.md` | 已支持该格式的客户端 |
| `llms.txt` | 站点文档索引（原始抓取） |
| `skill-creation/quickstart.md` | 从零写第一个 skill |
| `skill-creation/best-practices.md` | 技能边界、粒度、写作建议 |
| `skill-creation/optimizing-descriptions.md` | 怎么让 `description` 稳定触发 |
| `skill-creation/evaluating-skills.md` | 用 eval 驱动迭代，验证输出质量 |
| `skill-creation/using-scripts.md` | 在 skill 里打包和执行脚本 |
| `client-implementation/adding-skills-support.md` | 给一个 agent / 工具加 Skills 支持的实现指引 |
| `MANIFEST.json` | 来源 URL、sha256、字节数、抓取时间 |

## 规范要点（速记）

`SKILL.md` = YAML frontmatter + Markdown 正文，文件必须是一个目录里的 `SKILL.md`。

| 字段 | 必填 | 约束 |
|---|---|---|
| `name` | 是 | 1–64 字符；仅 `a-z`、`0-9`、`-`；不以 `-` 开头或结尾；不允许 `--`；**必须与父目录同名** |
| `description` | 是 | 1–1024 字符；写清「做什么」和「什么时候用」 |
| `license` | 否 | 许可证名，或指向随附的许可证文件 |
| `compatibility` | 否 | 1–500 字符；环境要求（目标产品、系统依赖、网络） |
| `metadata` | 否 | 字符串键值映射，供客户端存放规范外属性 |
| `allowed-tools` | 否 | 空格分隔的预授权工具列表（实验性） |

其他约定：

- 正文**无格式限制**，但建议 < 500 行 / < 5000 tokens，细节挪到 `references/`
- 渐进披露：元数据（约 100 tokens，启动时全量加载）→ 正文（激活时加载）→ 资源（按需）
- 引用其他文件用相对路径，且只深一层
- 校验工具：`skills-ref validate ./my-skill`

### skills-ref 是什么

官方仓库里的参考实现（`skills-ref/`），Python 项目，作者明确标注**仅供演示、不用于生产**。三个命令：

```
skills-ref validate path/to/skill          # 校验 frontmatter 与命名规则
skills-ref read-properties path/to/skill   # 解析成 JSON
skills-ref to-prompt skill-a skill-b       # 生成 <available_skills> XML
```

安装方式是 `pip install -e .` 或 `uv sync`，都要求可用的 Python 环境。本机 Python 是损坏的 Store 存根，因此没有安装；上面的规则已照抄进这份 README，SkillTidy 若要校验可自行实现，不必依赖它。

## 和 SkillTidy 的关系

SkillTidy 现在读 frontmatter 时只关心 `name`、`description`、`tags`（非规范字段）和其余键的扁平集合，**不做规范校验**。对照上面的表，目前没有检查：

- `name` 是否 1–64 字符、是否含大写或下划线、是否有首尾/连续连字符
- `name` 是否与目录名一致
- `description` 是否为空或超过 1024 字符
- `license` / `compatibility` / `allowed-tools` 的长度与类型

这些可以直接加进 `skilltidy check`（例如 `--strict-spec`），不影响现有的 drift / 重复判定。
