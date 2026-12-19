/**
 * dsh-user-skill — DSH plugin for global user skills shared by every workspace.
 *
 * A skill saved under `<skillRoot>/<name>/SKILL.md` is registered as a host-layer
 * skill provider, so every workspace and every agent scope sees it. The plugin
 * registers:
 *   - model tool `user_skill_create` — create/overwrite a global skill
 *   - model tool `user_skill_list`   — list global skills
 *   - slash command `/user-skill-save` — ask the model to distill this session
 *     into a global skill
 *   - slash command `/user-skill-list` — list global skills
 *
 * The root defaults to `$DSH_HOME/USER-SKILL` (usually `~/.dsh/USER-SKILL`) and
 * can be changed through plugin config `skillRoot`.
 */
import { randomUUID } from 'node:crypto'
import { access, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export const name = 'user-skill'
export const inject = ['skills']

/** Provider name inside `ctx.skills`. */
const PROVIDER_NAME = 'user-skill'
/** Origin bucket reported in skill summaries. */
const SKILL_SOURCE = 'user-dsh'
/** Same-layer rank; other providers in the host layer still win on lower rank. */
const SKILL_RANK = 300
/** Kebab-case grammar accepted by DSH skill discovery. */
const SKILL_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
/** Frontmatter keys DSH rejects; a file carrying them is skipped. */
const LEGACY_INVOCATION_KEYS = ['disableModelInvocation', 'modelInvocable', 'userInvocable']
const CREATE_PARAMS = ['name', 'description', 'content', 'whenToUse', 'overwrite']

/**
 * Mount the provider, tools and slash commands.
 * @param ctx - Cordis plugin context.
 * @param config - optional `{ skillRoot?, dshHome? }` from the composition row.
 */
export function apply(ctx, config = {}) {
  const skillRoot = resolveSkillRoot(config)
  let providerControl

  const provider = {
    name: PROVIDER_NAME,
    async list(options = {}) {
      throwIfAborted(options.signal)
      const { entries, complete } = await listSkillEntries(skillRoot, options.signal, ctx.logger)
      const candidates = entries.map(entry => toCandidate(entry))
      return complete ? candidates : { candidates, complete }
    },
    async get(candidate, options = {}) {
      throwIfAborted(options.signal)
      const locator = normalizeLocator(candidate?.locator)
      if (locator === undefined) return undefined
      const parsed = await loadSkillFile(locator.path, options.signal)
      if (parsed === undefined) return undefined
      return toDefinition(parsed, locator)
    },
  }

  ctx.effect(
    () => ctx.skills.registerProvider((control) => {
      providerControl = control
      return provider
    }),
    'dsh-user-skill: skill provider',
  )

  ctx.inject(['tools'], (scope) => {
    scope.effect(() => {
      const disposeCreate = scope.tools.register(createSkillTool(skillRoot, () => providerControl?.invalidate()))
      const disposeList = scope.tools.register(listSkillsTool(skillRoot))
      return () => {
        disposeCreate()
        disposeList()
      }
    }, 'dsh-user-skill: tools')
  })

  ctx.inject(['commands'], (scope) => {
    scope.effect(() => {
      const disposeSave = scope.commands.register(saveCommand('user-skill-save'))
      const disposeList = scope.commands.register(listCommand(skillRoot))
      return () => {
        disposeSave()
        disposeList()
      }
    }, 'dsh-user-skill: commands')
  })
}

// ── tools ───────────────────────────────────────────────────────────────────

/**
 * Build the `user_skill_create` model tool.
 * @param skillRoot - absolute global skill directory.
 * @param invalidate - invalidates the provider's skill catalog after a write.
 * @returns a raw DSH `ToolDefinition`.
 */
function createSkillTool(skillRoot, invalidate) {
  return {
    name: 'user_skill_create',
    description: `在 DSH 全局用户 skill 目录（${skillRoot}）创建或覆盖一个 skill（技能），保存为 <skill-name>/SKILL.md。保存到这里的 skill 对所有工作区通用。当用户要求把某个流程、经验、规范或工作方法保存成可复用的 skill 时调用此工具。`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          description: 'kebab-case 技能名（小写字母、数字、连字符），例如 release-checklist；同时作为目录名。',
        },
        description: {
          type: 'string',
          description: '一句话说明这个 skill 做什么、什么时候应该使用；会进入模型的 skill 目录。',
        },
        content: {
          type: 'string',
          description: 'SKILL.md 的 Markdown 正文：具体步骤、约束、注意事项和验证方法。',
        },
        whenToUse: {
          type: 'string',
          description: '可选：补充的适用时机说明。',
        },
        overwrite: {
          type: 'boolean',
          description: '同名 skill 已存在时是否覆盖，默认 false。',
        },
      },
      required: ['name', 'description', 'content'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string', enum: ['created', 'updated'] },
          name: { type: 'string' },
          path: { type: 'string' },
          message: { type: 'string' },
        },
        required: ['ok', 'action', 'name', 'path', 'message'],
      },
      render: (_args, value) => textBlocks(value.message),
    },
    async execute(args, exec) {
      throwIfAborted(exec?.signal)
      const input = validateCreateArgs(args)
      const directory = join(skillRoot, input.name)
      const targetPath = join(directory, 'SKILL.md')
      const flatPath = join(skillRoot, `${input.name}.md`)
      const directoryExisted = await pathExists(targetPath)
      const flatExisted = await flatSkillExists(flatPath, input.name, exec?.signal)
      const existingPath = directoryExisted ? targetPath : flatExisted ? flatPath : undefined
      if (existingPath !== undefined && input.overwrite !== true) {
        throw new Error(`skill "${input.name}" 已存在于 ${existingPath}；如需覆盖请传入 overwrite: true`)
      }

      await mkdir(directory, { recursive: true })
      const fileText = renderSkillFile(input)
      const tempPath = join(directory, `.SKILL.md.${process.pid}.${randomUUID()}.tmp`)
      try {
        await writeFile(tempPath, fileText, { encoding: 'utf8' })
        throwIfAborted(exec?.signal)
        await rename(tempPath, targetPath)
        if (flatExisted) await rm(flatPath, { force: true })
      } catch (error) {
        await rm(tempPath, { force: true }).catch(() => {})
        throw error
      }
      invalidate()
      const existed = directoryExisted || flatExisted
      return {
        ok: true,
        action: existed ? 'updated' : 'created',
        name: input.name,
        path: targetPath,
        message: `已${existed ? '更新' : '创建'}全局 skill "${input.name}"（所有工作区通用）：${targetPath}`,
      }
    },
  }
}

/**
 * Build the `user_skill_list` model tool.
 * @param skillRoot - absolute global skill directory.
 * @returns a raw DSH `ToolDefinition`.
 */
function listSkillsTool(skillRoot) {
  return {
    name: 'user_skill_list',
    description: `列出 DSH 全局用户 skill 目录（${skillRoot}）中保存的 skill（所有工作区通用）。`,
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          root: { type: 'string' },
          skills: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                name: { type: 'string' },
                description: { type: 'string' },
                path: { type: 'string' },
              },
              required: ['name', 'description', 'path'],
            },
          },
          message: { type: 'string' },
        },
        required: ['ok', 'root', 'skills', 'message'],
      },
      render: (_args, value) => textBlocks(value.message),
    },
    async execute(_args, exec) {
      throwIfAborted(exec?.signal)
      const { entries } = await listSkillEntries(skillRoot, exec?.signal)
      const skills = entries.map(entry => ({
        name: entry.parsed.name,
        description: entry.parsed.description,
        path: entry.locator.path,
      }))
      return {
        ok: true,
        root: skillRoot,
        skills,
        message: skills.length === 0
          ? `全局用户 skill 目录为空：${skillRoot}`
          : `全局用户 skill（${skillRoot}）共 ${skills.length} 个：\n`
            + skills.map(skill => `- ${skill.name}: ${skill.description}（${skill.path}）`).join('\n'),
      }
    },
  }
}

// ── slash commands ──────────────────────────────────────────────────────────

/**
 * Build the `/user-skill-save` command. It asks the model to distill the current
 * session into a global skill by calling `user_skill_create`.
 * @param commandName - registered command name.
 * @returns a DSH `CommandDefinition`.
 */
function saveCommand(commandName) {
  return {
    definitionId: `dsh-user-skill:${commandName}`,
    name: commandName,
    description: '把当前会话中的流程或经验整理为全局 skill（所有工作区通用）',
    input: { hint: '<skill-name> [补充要求]' },
    handler(invocation) {
      const raw = typeof invocation?.rawInput === 'string' ? invocation.rawInput.trim() : ''
      const tokens = raw.split(/\s+/).filter(Boolean)
      const named = tokens.length > 0 && SKILL_NAME.test(tokens[0]) ? tokens.shift() : undefined
      const requirement = tokens.join(' ').trim()
      const lines = [
        '请把本次会话中值得复用的流程或经验整理成一个 DSH 全局 skill（保存后所有工作区通用），并调用 user_skill_create 工具保存。',
        named !== undefined
          ? `指定 skill 名：${named}`
          : 'skill 名由你根据内容取一个 kebab-case 名称。',
        requirement !== '' ? `用户补充要求：${requirement}` : '',
        '要求：description 明确写出何时使用这个 skill；content 写明具体步骤、约束、注意事项和验证方法；只整理本次会话中真实出现且可复用的信息，不要编造。',
      ].filter(line => line !== '')
      try {
        invocation.agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: lines.join('\n') }],
          source: { kind: 'user' },
        })
      } catch (error) {
        return { kind: 'error', text: `无法提交整理请求：${errorMessage(error)}` }
      }
      return {
        kind: 'success',
        text: named !== undefined
          ? `已请求模型整理并保存全局 skill “${named}”。`
          : '已请求模型整理并保存全局 skill。',
      }
    },
  }
}

/**
 * Build the `/user-skill-list` command.
 * @param skillRoot - absolute global skill directory.
 * @returns a DSH `CommandDefinition`.
 */
function listCommand(skillRoot) {
  return {
    definitionId: 'dsh-user-skill:user-skill-list',
    name: 'user-skill-list',
    description: '列出全局用户 skill（所有工作区通用）',
    async handler(invocation) {
      try {
        const { entries } = await listSkillEntries(skillRoot, invocation?.signal)
        if (entries.length === 0) {
          return { kind: 'success', text: `全局用户 skill 目录为空：${skillRoot}` }
        }
        const lines = entries.map(entry => `- ${entry.parsed.name}: ${entry.parsed.description}`)
        return {
          kind: 'success',
          text: `全局用户 skill（${skillRoot}）共 ${entries.length} 个：\n${lines.join('\n')}`,
        }
      } catch (error) {
        return { kind: 'error', text: `读取全局 skill 失败：${errorMessage(error)}` }
      }
    },
  }
}

// ── skill provider helpers ──────────────────────────────────────────────────

/**
 * Scan the global skill root (one level deep: `<name>/SKILL.md` or `<name>.md`).
 * @param root - absolute skill root.
 * @param signal - optional cancellation signal.
 * @param logger - optional Cordis logger for unreadable entries.
 * @returns parsed skill entries with absolute locators and whether discovery was complete.
 */
async function listSkillEntries(root, signal, logger) {
  throwIfAborted(signal)
  let dirents
  try {
    dirents = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { entries: [], complete: true }
    throw error
  }
  const sorted = [...dirents].sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0)
  const entries = []
  let complete = true
  for (const dirent of sorted) {
    throwIfAborted(signal)
    if (dirent.name.startsWith('.')) continue
    const entryPath = join(root, dirent.name)
    let info
    try {
      info = dirent.isSymbolicLink() ? await stat(entryPath) : dirent
    } catch {
      continue
    }
    let filePath
    let directory
    if (info.isDirectory()) {
      directory = entryPath
      filePath = join(entryPath, 'SKILL.md')
    } else if (info.isFile() && dirent.name.endsWith('.md')) {
      directory = root
      filePath = entryPath
    } else {
      continue
    }
    let parsed
    try {
      parsed = await loadSkillFile(filePath, signal)
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted === true) throw error
      complete = false
      logger?.warn?.(`dsh-user-skill: failed to read skill file ${filePath}: ${errorMessage(error)}`)
      continue
    }
    if (parsed === undefined) continue
    entries.push({
      parsed,
      locator: { path: resolve(filePath), directory: resolve(directory) },
    })
  }
  return { entries, complete }
}

/**
 * Check whether a flat `<name>.md` skill file already declares `skillName`.
 * @param flatPath - absolute flat skill file path.
 * @param skillName - requested skill name.
 * @param signal - optional cancellation signal.
 * @returns true when the flat file exists and declares the same skill name.
 */
async function flatSkillExists(flatPath, skillName, signal) {
  const parsed = await loadSkillFile(flatPath, signal).catch((error) => {
    if (error?.name === 'AbortError') throw error
    return undefined
  })
  return parsed?.name === skillName
}

/**
 * Read and parse one skill file; missing or invalid files yield undefined.
 * @param filePath - absolute instruction file path.
 * @param signal - optional cancellation signal.
 * @returns parsed skill, or undefined when absent/invalid.
 */
async function loadSkillFile(filePath, signal) {
  throwIfAborted(signal)
  let raw
  try {
    raw = await readFile(filePath, { encoding: 'utf8', signal })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'EISDIR') return undefined
    throw error
  }
  return parseSkillText(raw, filePath)
}

/**
 * Parse the skill contract DSH accepts: YAML frontmatter with kebab-case
 * `name`, non-empty `description`, optional `whenToUse`, plus the two
 * invocation switches.
 * @param raw - complete SKILL.md text.
 * @param filePath - absolute file path recorded on the parsed skill.
 * @returns parsed skill fields, or undefined when invalid.
 */
function parseSkillText(raw, filePath) {
  const split = splitFrontmatter(raw)
  if (split === undefined) return undefined
  const data = parseFrontmatterScalars(split.yaml)
  if (LEGACY_INVOCATION_KEYS.some(key => data.has(key))) return undefined
  const skillName = stringValue(data.get('name'))
  const description = stringValue(data.get('description'))
  if (skillName === undefined || description === undefined || !SKILL_NAME.test(skillName)) return undefined
  const whenToUse = stringValue(data.get('whenToUse'))
  const disableModelInvocation = booleanValue(data, 'disable-model-invocation')
  const userInvocable = booleanValue(data, 'user-invocable')
  if (disableModelInvocation === null || userInvocable === null) return undefined
  return {
    name: skillName,
    description,
    ...(whenToUse !== undefined ? { whenToUse } : {}),
    invocation: {
      modelInvocable: disableModelInvocation !== true,
      userInvocable: userInvocable !== false,
    },
    content: split.body.trim(),
    path: filePath,
  }
}

/**
 * Convert one scanned entry into a DSH `SkillCandidate`.
 * @param entry - entry produced by `listSkillEntries`.
 * @returns provider candidate.
 */
function toCandidate(entry) {
  const { parsed, locator } = entry
  return {
    name: parsed.name,
    description: parsed.description,
    ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
    invocation: parsed.invocation,
    source: SKILL_SOURCE,
    provider: PROVIDER_NAME,
    rank: SKILL_RANK,
    locator,
    resourceBase: { kind: 'directory', path: locator.directory },
    path: locator.path,
  }
}

/**
 * Convert a freshly parsed skill into a DSH `SkillDefinition`.
 * @param parsed - parsed skill from `loadSkillFile`.
 * @param locator - provider-owned locator.
 * @returns complete skill definition.
 */
function toDefinition(parsed, locator) {
  return {
    name: parsed.name,
    description: parsed.description,
    ...(parsed.whenToUse !== undefined ? { whenToUse: parsed.whenToUse } : {}),
    invocation: parsed.invocation,
    source: SKILL_SOURCE,
    provider: PROVIDER_NAME,
    resourceBase: { kind: 'directory', path: locator.directory },
    path: locator.path,
    content: parsed.content,
  }
}

/**
 * Recover the file path and directory from a candidate locator.
 * @param locator - provider-owned locator stored on the candidate.
 * @returns normalized locator, or undefined when malformed.
 */
function normalizeLocator(locator) {
  if (typeof locator === 'string') return { path: locator, directory: dirname(locator) }
  if (typeof locator !== 'object' || locator === null) return undefined
  if (typeof locator.path !== 'string') return undefined
  const directory = typeof locator.directory === 'string' ? locator.directory : dirname(locator.path)
  return { path: locator.path, directory }
}

// ── skill file format ───────────────────────────────────────────────────────

/**
 * Produce the SKILL.md text for a new global skill.
 * @param input - validated creation input.
 * @returns complete file text ending with a newline.
 */
function renderSkillFile(input) {
  const lines = [
    '---',
    `name: ${yamlString(input.name)}`,
    `description: ${yamlString(input.description)}`,
  ]
  if (input.whenToUse !== undefined) lines.push(`whenToUse: ${yamlString(input.whenToUse)}`)
  lines.push('---')
  const body = input.content.replace(/\r\n?/g, '\n').replace(/^\n+/, '').trimEnd()
  return `${lines.join('\n')}\n\n${body}\n`
}

/**
 * Serialize a string as a YAML double-quoted scalar (JSON string escaping is
 * valid YAML double-quote escaping).
 * @param value - raw string.
 * @returns quoted scalar.
 */
function yamlString(value) {
  return JSON.stringify(value)
}

/**
 * Split leading `---` frontmatter from the markdown body, mirroring DSH's
 * `skill-filesystem` parser.
 * @param raw - complete file text.
 * @returns frontmatter YAML and body, or undefined when no complete fence.
 */
function splitFrontmatter(raw) {
  const firstLineEnd = raw.indexOf('\n')
  if (firstLineEnd < 0) return undefined
  if (raw.slice(0, firstLineEnd).replace(/\r$/, '') !== '---') return undefined
  let lineStart = firstLineEnd + 1
  while (lineStart <= raw.length) {
    const nextNewline = raw.indexOf('\n', lineStart)
    const lineEnd = nextNewline < 0 ? raw.length : nextNewline
    const line = raw.slice(lineStart, lineEnd).replace(/\r$/, '')
    if (line === '---') {
      return {
        yaml: raw.slice(firstLineEnd + 1, lineStart),
        body: nextNewline < 0 ? '' : raw.slice(nextNewline + 1),
      }
    }
    if (nextNewline < 0) return undefined
    lineStart = nextNewline + 1
  }
  return undefined
}

/**
 * Parse flat top-level YAML scalars (strings, booleans, block scalars) from
 * frontmatter. Nested structures are skipped; the provider only reads the
 * fields DSH's skill contract defines.
 * @param yaml - frontmatter text between the fences.
 * @returns map of top-level key to string or boolean value.
 */
function parseFrontmatterScalars(yaml) {
  const values = new Map()
  const lines = yaml.split(/\r?\n/)
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    index += 1
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (/^\s/.test(line)) continue
    const match = /^([A-Za-z0-9_.-]+):(?:\s*(.*))?$/.exec(line)
    if (match === null) continue
    const key = match[1]
    let rest = (match[2] ?? '').trim()

    if (/^[|>](?:[+-]?\d?|\d?[+-]?)$/.test(rest)) {
      const folded = rest.startsWith('>')
      const blockLines = []
      while (index < lines.length) {
        const next = lines[index]
        if (next.trim() === '') {
          blockLines.push('')
          index += 1
          continue
        }
        if (!/^\s/.test(next)) break
        blockLines.push(next)
        index += 1
      }
      const indents = blockLines.filter(item => item.trim() !== '').map(item => item.match(/^\s*/)[0].length)
      const indent = indents.length > 0 ? Math.min(...indents) : 0
      const dedented = blockLines.map(item => item.slice(Math.min(indent, item.length))).join('\n').replace(/\n+$/, '')
      values.set(key, folded ? dedented.replace(/\n+/g, ' ') : dedented)
      continue
    }

    if (rest.startsWith('"')) {
      const quoted = /^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/.exec(rest)
      if (quoted !== null) {
        try {
          values.set(key, JSON.parse(`"${quoted[1]}"`))
          continue
        } catch {
          // Fall through to a lenient unquote for non-JSON YAML escapes.
        }
      }
      values.set(key, rest.replace(/^"/, '').replace(/"$/, ''))
      continue
    }

    if (rest.startsWith("'")) {
      const quoted = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(rest)
      if (quoted !== null) {
        values.set(key, quoted[1].replace(/''/g, "'"))
        continue
      }
      values.set(key, rest.replace(/^'/, '').replace(/'$/, ''))
      continue
    }

    const comment = rest.search(/\s#/)
    if (comment >= 0) rest = rest.slice(0, comment).trim()
    if (rest === '' || rest === 'null' || rest === 'Null' || rest === 'NULL' || rest === '~') values.set(key, null)
    else if (rest === 'true') values.set(key, true)
    else if (rest === 'false') values.set(key, false)
    else if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(rest)) values.set(key, Number(rest))
    else values.set(key, rest)
  }
  return values
}

/**
 * Read a string value from parsed frontmatter.
 * @param value - raw map value.
 * @returns non-empty string or undefined.
 */
function stringValue(value) {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/**
 * Parse a YAML boolean frontmatter field.
 * @param data - parsed frontmatter map.
 * @param key - field name.
 * @returns boolean, undefined when absent, or null when invalid.
 */
function booleanValue(data, key) {
  if (!data.has(key)) return undefined
  const value = data.get(key)
  if (typeof value === 'boolean') return value
  if (value === 1) return true
  if (value === 0) return false
  if (typeof value === 'string') {
    const normalized = value.toLowerCase()
    if (normalized === 'true' || normalized === 'yes' || normalized === 'on' || normalized === '1') return true
    if (normalized === 'false' || normalized === 'no' || normalized === 'off' || normalized === '0') return false
  }
  return null
}

// ── argument validation & general helpers ───────────────────────────────────

/**
 * Validate raw tool arguments for `user_skill_create`.
 * @param args - model-supplied arguments (unvalidated for raw tool definitions).
 * @returns normalized input.
 */
function validateCreateArgs(args) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new Error('参数必须是一个对象')
  }
  const unknown = Object.keys(args).filter(key => !CREATE_PARAMS.includes(key))
  if (unknown.length > 0) throw new Error(`不支持的参数：${unknown.join(', ')}`)
  const skillName = typeof args.name === 'string' ? args.name.trim() : ''
  if (!SKILL_NAME.test(skillName)) {
    throw new Error('name 必须是 kebab-case（小写字母、数字、连字符），例如 release-checklist')
  }
  const description = typeof args.description === 'string' ? args.description.trim() : ''
  if (description === '') throw new Error('description 不能为空')
  const content = typeof args.content === 'string' ? args.content : ''
  if (content.trim() === '') throw new Error('content 不能为空')
  let whenToUse
  if (args.whenToUse !== undefined) {
    if (typeof args.whenToUse !== 'string') throw new Error('whenToUse 必须是字符串')
    if (args.whenToUse.trim() !== '') whenToUse = args.whenToUse.trim()
  }
  let overwrite = false
  if (args.overwrite !== undefined) {
    if (typeof args.overwrite !== 'boolean') throw new Error('overwrite 必须是布尔值')
    overwrite = args.overwrite
  }
  return { name: skillName, description, content, whenToUse, overwrite }
}

/**
 * Resolve the global skill root from plugin config, `$DSH_HOME`, or `~/.dsh`.
 * @param config - plugin config.
 * @returns absolute skill directory.
 */
function resolveSkillRoot(config) {
  if (config !== undefined && config !== null && typeof config !== 'object') {
    throw new Error('dsh-user-skill: plugin config must be an object')
  }
  const configuredRoot = config?.skillRoot
  if (configuredRoot !== undefined && (typeof configuredRoot !== 'string' || configuredRoot.trim() === '')) {
    throw new Error('dsh-user-skill: config.skillRoot must be a non-empty path string')
  }
  const configuredHome = config?.dshHome
  if (configuredHome !== undefined && (typeof configuredHome !== 'string' || configuredHome.trim() === '')) {
    throw new Error('dsh-user-skill: config.dshHome must be a non-empty path string')
  }
  if (typeof configuredRoot === 'string') return resolve(expandHome(configuredRoot.trim()))
  const dshHome = typeof configuredHome === 'string'
    ? resolve(expandHome(configuredHome.trim()))
    : resolveDshHome()
  return resolve(join(dshHome, 'USER-SKILL'))
}

/**
 * Resolve DSH home: `$DSH_HOME` then `~/.dsh`.
 * @returns absolute DSH home path.
 */
function resolveDshHome() {
  const envHome = process.env.DSH_HOME
  if (typeof envHome === 'string' && envHome.trim() !== '') return resolve(expandHome(envHome.trim()))
  return join(homedir(), '.dsh')
}

/**
 * Expand a leading `~` path segment.
 * @param value - configured path.
 * @returns expanded path.
 */
function expandHome(value) {
  if (value === '~') return homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2))
  return value
}

/**
 * Check whether a path exists.
 * @param path - absolute path.
 * @returns true when accessible.
 */
async function pathExists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Throw the abort reason when the signal is already aborted.
 * @param signal - optional AbortSignal.
 */
function throwIfAborted(signal) {
  if (signal?.aborted !== true) return
  if (signal.reason instanceof Error) throw signal.reason
  const error = new Error(typeof signal.reason === 'string' ? signal.reason : '操作已取消')
  error.name = 'AbortError'
  throw error
}

/**
 * Format a string as one text content block.
 * @param value - message text.
 * @returns content blocks array.
 */
function textBlocks(value) {
  return [{ type: 'text', text: String(value ?? '') }]
}

/**
 * Extract a readable message from an unknown error value.
 * @param error - thrown value.
 * @returns message string.
 */
function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
