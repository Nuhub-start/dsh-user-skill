# dsh-user-skill

[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 插件：创建和管理**全局用户 Skill**，保存一次，所有工作区、所有会话和所有 Agent 都能使用。

普通 Skill 通常只在某个项目目录（`.dsh/skills` / `.agents/skills`）里生效；`dsh-user-skill` 把 Skill 统一保存到 `$DSH_HOME/USER-SKILL`（默认 `~/.dsh/USER-SKILL`），并以 host 层 Skill Provider 的方式注册进 `ctx.skills`，因此对每个工作区都可见。

## 功能

- **全局 Skill Provider**：扫描 `$DSH_HOME/USER-SKILL`，支持 `<name>/SKILL.md` 目录包和 `<name>.md` 单文件两种格式，provider 名为 `user-skill`，来源标记为 `user-dsh`。
- **模型工具**
  - `user_skill_create`：把流程、经验或规范保存为全局 Skill（支持覆盖保护、kebab-case 校验、原子写入）。
  - `user_skill_list`：列出当前已保存的全部全局 Skill。
- **斜杠命令**
  - `/user-skill-save [skill-name] [补充要求]`：让模型把当前会话中可复用的经验整理成全局 Skill 并保存。
  - `/user-skill-list`：列出全局 Skill。
- **与 DSH Skill 规范一致**：解析 `SKILL.md` frontmatter 的 `name`、`description`、`whenToUse`、`disable-model-invocation`、`user-invocable`，拒绝旧版 camelCase 调用开关；Skill 正文和资源按目录作为 `resourceBase` 加载。
- **优先级**：项目级 Skill（`project-dsh` / `project-agents`，rank 100/200）仍优先于全局用户 Skill（rank 300）；全局用户 Skill 优先于 `~/.dsh/skills`（rank 400）、`~/.agents/skills`（rank 500）等同名用户目录 Skill。

## 安装

通过 DSH 的 profile 机制安装（需要 DSH ≥ 0.1.0-rc.1；已在 DSH 0.3.0-rc.4 上验证）：

```sh
# 直接从 GitHub 安装
dsh plugin --profile <profile> add github:Nuhub-start/dsh-user-skill

# 或从本地 checkout 安装
dsh plugin --profile <profile> add /path/to/dsh-user-skill
```

安装后可以先检查生效配置，再启动：

```sh
dsh --profile <profile> --dump-config   # 应能看到 "# == dsh-user-skill" 层以及 id: user-skill 的行
dsh --profile <profile>
```

卸载：

```sh
dsh plugin --profile <profile> remove dsh-user-skill
```

> 本包是纯 JavaScript（无构建步骤、无运行时依赖），从 GitHub 安装不需要额外授权构建脚本。

## 配置

插件通过 `cordis.patch.yml` 插入一行 `id: user-skill`、`name: dsh-user-skill` 的插件行。可选配置：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `skillRoot` | `$DSH_HOME/USER-SKILL` | 全局用户 Skill 根目录；支持 `~` 展开。配置后优先于 `dshHome`。 |
| `dshHome` | `$DSH_HOME` 或 `~/.dsh` | DSH 配置根目录；未配置 `skillRoot` 时使用 `<dshHome>/USER-SKILL`。 |

默认目录通常为 `~/.dsh/USER-SKILL`。如需修改，在你 profile 的 `cordis.patch.yml`（或 home 级 `$DSH_HOME/cordis.patch.yml`）中覆盖整行配置：

```yaml
- id: user-skill
  name: dsh-user-skill
  config:
    skillRoot: /path/to/USER-SKILL
```

## 使用

### 模型工具

#### `user_skill_create`

创建或覆盖一个全局 Skill，写入 `<skillRoot>/<name>/SKILL.md`。

| 参数 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | kebab-case Skill 名（小写字母、数字、连字符），同时作为目录名，例如 `release-checklist`。 |
| `description` | 是 | 一句话说明 Skill 做什么、何时使用；会进入模型的 Skill 目录。 |
| `content` | 是 | `SKILL.md` 的 Markdown 正文：步骤、约束、注意事项和验证方法。 |
| `whenToUse` | 否 | 补充的适用时机说明。 |
| `overwrite` | 否 | 同名 Skill 已存在时是否覆盖，默认 `false`。 |

返回：`{ ok, action: 'created' | 'updated', name, path, message }`。

- 同名 Skill 已存在（目录包 `<name>/SKILL.md` 或单文件 `<name>.md`）且未传 `overwrite: true` 时会报错，避免误覆盖。
- 覆盖单文件 Skill 时会写入目录包并移除旧的 `<name>.md`，避免同名重复。
- 写入采用临时文件 + rename 的原子方式，并在成功后立即刷新 Skill 目录缓存。

#### `user_skill_list`

无参数。返回 `{ ok, root, skills: [{ name, description, path }], message }`。

### 斜杠命令

- `/user-skill-save [skill-name] [补充要求]`
  向当前会话追加一条请求，让模型把本次会话中真实出现且可复用的流程整理成全局 Skill，并调用 `user_skill_create` 保存。
  - 例如：`/user-skill-save release-checklist 重点写验证步骤`
  - 不指定 `skill-name` 时由模型根据内容取 kebab-case 名称。
- `/user-skill-list`
  直接扫描全局 Skill 目录并返回列表。

### 手动编写 Skill

也可以直接在本机创建文件，无需调用工具。

目录包格式（推荐，可附带 `references/`、`scripts/`、`assets/` 等相对资源）：

```
~/.dsh/USER-SKILL/
└── release-checklist/
    ├── SKILL.md
    └── references/
        └── checklist.md
```

单文件格式：

```
~/.dsh/USER-SKILL/
└── release-checklist.md
```

`SKILL.md` 示例：

```markdown
---
name: release-checklist
description: 发布前检查清单，确保变更、影响和升级提示完整。
whenToUse: 当用户要求准备发布或整理版本说明时使用。
disable-model-invocation: false
user-invocable: true
---

# 发布检查

1. 读取当前分支相对上一个版本的 Git diff。
2. 按「变化 / 影响 / 升级提示」整理说明。
3. 核对测试和构建结果后再发布。
```

frontmatter 字段：

| 字段 | 必填 | 说明 |
|---|---|---|
| `name` | 是 | kebab-case 名称，同时是模型调用该 Skill 时使用的标识。 |
| `description` | 是 | 非空描述；决定模型何时发现并使用该 Skill。 |
| `whenToUse` | 否 | 补充适用时机。 |
| `disable-model-invocation` | 否 | `true` 时从模型目录中隐藏；支持 YAML 布尔值及 `true/false`、`yes/no`、`on/off`、`1/0`。 |
| `user-invocable` | 否 | `false` 时从用户命令面隐藏；取值规则同上。 |

注意：

- 旧版 camelCase 字段 `disableModelInvocation`、`modelInvocable`、`userInvocable` 会被拒绝，包含它们的 Skill 会被跳过。
- 支持引号字符串、行内 `#` 注释、`|` / `>` 块标量和 `null` / 布尔 / 数字等基础 YAML 标量。
- 以 `.` 开头的目录/文件（例如 `.system`）会被忽略。
- 通过工具创建或覆盖 Skill 会立即刷新 DSH 的 Skill 目录；直接用外部编辑器手动新增或修改 frontmatter 时，正文会在下次加载 Skill 时读取，目录条目变更需重启或重新加载 DSH 后生效。

## 工作原理

1. `apply()` 通过 `ctx.skills.registerProvider(...)` 注册同步 Provider（`name: 'user-skill'`），扫描 `skillRoot` 下的单层 `<name>/SKILL.md` 与 `<name>.md`。
2. 每个合法 Skill 会生成带 `locator` 与 `resourceBase` 的 `SkillCandidate`；`get()` 每次重新读取文件并返回完整 `SkillDefinition`（`source: 'user-dsh'`、`rank: 300`）。
3. `ctx.inject(['tools'], ...)` 和 `ctx.inject(['commands'], ...)` 分别按需注册模型工具和斜杠命令；即使组合中没有启用 `tools` 或 `commands` 服务，Provider 仍可独立工作。
4. `user_skill_create` 写入成功后调用 Provider 的 `invalidate()`，触发 `skills/change` 并清空 Skill 目录缓存。

## 仓库结构

```
dsh-user-skill/
├── index.js            # 插件入口：Provider、工具、斜杠命令、SKILL.md 解析
├── cordis.patch.yml    # 组合包 patch：向 profile 插入 user-skill 插件行
├── package.json        # 包元信息与 dsh.bundle manifest
├── README.md
└── LICENSE
```

## 兼容性

- DSH：`engines.dsh = ">=0.1.0-rc.1"`（已基于 DSH 0.3.0-rc.4 的 `@deepseek-ai/dsh-skill`、`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-commands` 验证）
- Node.js：`>=18`

## License

[MIT](./LICENSE)
