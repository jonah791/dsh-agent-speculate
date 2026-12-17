/**
 * dsh-agent-speculate —— **投机执行**（文章《Super-agent 设计探索》§3.4 提前行动）。
 *
 * ★ 文章原话：
 *   「借鉴计算机系统中的投机执行（Speculative Execution）思想，Agent 可以在**还不确定结果
 *    是否会被采用时**，根据环境信号在后台提前尝试，通过消耗额外的后台算力来减少**人类的
 *    等待与介入成本**。**结果有价值就交付，没有价值就丢弃。**」
 *   「…配置了一条"**静默复现并修复**"策略：…Agent 先在后台尝试复现并寻找修复方案，
 *    **只有在确认问题并找到简单的修复方案后**，才会把结果交付给用户，**否则全程保持安静。**」
 *
 * ★ 本插件存在的理由（本机现在的缺口）：
 *   · `durable_task` 的语义是「活提交了 ⇒ **必须**收结果」（账本逼着你看）；
 *   · `run_in_background` 的语义是「跑完 ⇒ **必然**通知」（通知是它的价值）；
 *   · `taskboard` 没有「判断它不值得做」这一档（只有 pending/claimed/blocked）。
 *   ⇒ 三者都预设「这件事得做」。而投机的前提是**它可能根本不值得做**。
 *   本插件把「**白干**」变成一等公民：弃置不是失败，是一个**正常结局**。
 *
 * ★ 三条结构约束（防「判断被悄悄机械化」）：
 *   1. `speculate_check` 的返回 schema 里**没有** verdict / recommendation / valuable
 *      这类字段——字段的位置就是一次授权：一旦有它，下游就会开始用它，
 *      然后「由主体判断」这条要求**静默消失**，而系统照常工作、没有任何东西会报错。
 *   2. `speculate_verdict` 的 `reason` **空串拒收**——无理由的裁决在事后不可辩护也不可推翻。
 *   3. **过期不许交付**——公开研究（ghx ADR-0031 引 Speculative Actions, arXiv 2510.04371）
 *      的判据是「**every stale hit is worse than a miss**」：交付过期结果是**信任失败**，
 *      而 miss 只浪费算力。本插件对过期 `delivered` 是**拒绝**，不是警告。
 *
 * ★ 「静默」是结构不是自觉：本插件**没有任何发送通道**——不 import telegram、不写 outbox、
 *   不订阅事件总线、不调 agent.steer、不起定时器。⇒ 不是我忍住不说，是**没有那条通路**。
 *
 * ⚠ 已知边界（如实标注）：
 *   · `speculate_start` **不检查命令内容**（它读不懂语义，硬编码黑名单是自欺）。
 *     「副作用必须可回收」这条线靠写命令那一刻的自检，机制只保证**那条命令被永久记下来**
 *     （meta.json 只写一次，事后能问「我投机的到底是不是可回收的」）。见 semantic.md §4。
 *   · **没有定期提醒**：跑完不通知、不进上下文。代价是我可能忘了读——
 *     出口是 `speculate_list` 的「待裁决 N 条 / 最老多久」读数。
 */
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { spawn } from 'node:child_process'
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync,
  readSync, statSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import {
  foldSpeculation, judgeVerdictAllowed, newSpeculationId, SPECULATION_ID_PATTERN,
  type FoldResult, type LedgerEvent,
} from './speculation.ts'
import {
  probePid, readLedger, resolveSpeculationsRoot, speculationPaths, tailFile,
} from './path-fs.ts'

export const name = 'agent-speculate'
export const inject = ['tools'] as const

export interface Config {
  enabled: boolean
  /** 投机数据根目录。空串 ⇒ `<DSH_HOME>/speculations`。 */
  speculationsRoot: string
  /** 缺省存活期（分钟）。0 = 不过期（**不推荐**：stale hit 比 miss 更糟）。 */
  defaultTtlMinutes: number
  /** submitted 后多久仍无 started ⇒ 判启动失败（毫秒）。 */
  pendingTimeoutMs: number
  /** `speculate_check` 返回的输出尾部字节数。 */
  tailBytes: number
}

export const Config = z.object({
  enabled: z.boolean().default(true),
  speculationsRoot: z.string().default(''),
  defaultTtlMinutes: z.number().default(360),
  pendingTimeoutMs: z.number().default(60000),
  tailBytes: z.number().default(4000),
})

/** meta.json —— 一次投机的**元数据**（只写一次，永不修改）。 */
interface SpeculationMeta {
  id: string
  /** 环境信号：什么让我觉得这事可能值得提前做（可空）。 */
  signal: string
  /** 赌的是什么（必填）。 */
  hypothesis: string
  /** 交付判据（必填，**事前写**）——见 semantic.md §3.1。 */
  deliveryCriterion: string
  command: string
  cwd: string
  createdAtMs: number
  /** null = 不过期。 */
  expiresAtMs: number | null
}

/** 读一条投机的元数据；读不到 / 坏掉返回 null（**不造假**）。 */
function readMeta(path: string): SpeculationMeta | null {
  if (!existsSync(path)) return null
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown
    if (raw === null || typeof raw !== 'object') return null
    const m = raw as Partial<SpeculationMeta>
    if (typeof m.id !== 'string' || typeof m.hypothesis !== 'string' || typeof m.deliveryCriterion !== 'string') return null
    return {
      id: m.id,
      signal: typeof m.signal === 'string' ? m.signal : '',
      hypothesis: m.hypothesis,
      deliveryCriterion: m.deliveryCriterion,
      command: typeof m.command === 'string' ? m.command : '',
      cwd: typeof m.cwd === 'string' ? m.cwd : '',
      createdAtMs: typeof m.createdAtMs === 'number' ? m.createdAtMs : 0,
      expiresAtMs: typeof m.expiresAtMs === 'number' ? m.expiresAtMs : null,
    }
  } catch {
    return null
  }
}

/** 把 JSONL 读成 `LedgerEvent[]`（只留形状像事件的，其余交给 fold 计 badLines）。 */
function asEvents(raw: unknown[]): LedgerEvent[] {
  const out: LedgerEvent[] = []
  for (const item of raw) {
    if (item === null || typeof item !== 'object') continue
    const ev = item as { type?: unknown }
    if (typeof ev.type !== 'string') continue
    out.push(item as LedgerEvent)
  }
  return out
}

/** 毫秒转人读时长。 */
function humanDuration(ms: number): string {
  if (ms < 1000) return String(Math.round(ms)) + 'ms'
  const s = Math.floor(ms / 1000)
  if (s < 60) return String(s) + 's'
  const m = Math.floor(s / 60)
  if (m < 60) return String(m) + 'm' + String(s % 60) + 's'
  const h = Math.floor(m / 60)
  return String(h) + 'h' + String(m % 60) + 'm'
}

/** 状态标签（人读）。 */
const RUN_LABEL: Record<string, string> = {
  unknown: '不可追溯',
  pending: '待报到',
  running: '在跑',
  done: '跑完了',
  failed: '失败',
  dead: '进程没了（活没干完）',
}

const VERDICT_LABEL: Record<string, string> = {
  none: '未裁决',
  delivered: '已交付',
  discarded: '已弃置',
}

export function apply(ctx: Context, config: Config): void {
  if (!config.enabled) return

  const root = resolveSpeculationsRoot(config, process.env as { DSH_HOME?: string }, homedir())
  const defaultTtlMinutes = Math.max(0, Math.floor(config.defaultTtlMinutes))
  const pendingTimeoutMs = Math.max(1000, Math.floor(config.pendingTimeoutMs))
  const tailBytes = Math.max(256, Math.floor(config.tailBytes))

  /** 插件根下的两个脚本（编译后 lib/index.js ⇒ ../scripts/ 即包根/scripts）。 */
  const spawnScript = fileURLToPath(new URL('../scripts/spawn-detached.mjs', import.meta.url))
  const runnerScript = fileURLToPath(new URL('../scripts/runner.mjs', import.meta.url))

  function ensureRoot(): void {
    if (!existsSync(root)) mkdirSync(root, { recursive: true })
  }

  /** 列出全部投机 id（按名字排序 = 按时间排序）。读不到目录 ⇒ 空数组。 */
  function listIds(): string[] {
    if (!existsSync(root)) return []
    try {
      return readdirSync(root, { withFileTypes: true })
        .filter((d) => d.isDirectory() && SPECULATION_ID_PATTERN.test(d.name))
        .map((d) => d.name)
        .sort()
    } catch {
      return []
    }
  }

  /** 读一条投机的完整读数。meta 读不到 ⇒ null（**「读不到」≠「没有」**）。 */
  function foldOne(id: string, nowMs: number): { meta: SpeculationMeta; fold: FoldResult & { badLines: number } } | null {
    if (!SPECULATION_ID_PATTERN.test(id)) return null
    const paths = speculationPaths(root, id)
    const meta = readMeta(paths.meta)
    if (meta === null) return null
    const { events, badLines } = readLedger(paths.ledger, {
      existsSync, readFileSync: (p: string, enc: string) => readFileSync(p, enc as BufferEncoding),
    })
    const evs = asEvents(events)
    // pid：取最后一条带 pid 的 started 事件
    let pid: number | undefined
    for (const ev of evs) {
      if (ev.type === 'started' && typeof ev.pid === 'number') pid = ev.pid
    }
    const fold = foldSpeculation(evs, {
      pidAlive: probePid(pid),
      nowMs,
      pendingTimeoutMs,
      expiresAtMs: meta.expiresAtMs,
    })
    return { meta, fold: { ...fold, badLines: fold.badLines + badLines } }
  }

  // ————————————————————————— 工具 —————————————————————————

  const startTool: ToolDefinition = defineTool({
    name: 'speculate_start',
    deferLoading: true,
    description:
      '★ **投机执行**：在**还不确定结果会不会被采用**时，先在后台把活干起来。'
      + '结果有价值就交付（`speculate_verdict` 选 delivered），没价值就丢弃（选 discarded）——'
      + '**弃置是正常结局，不是失败**。'
      + '\n\n**它不会通知任何人**：跑完不发消息、不进上下文、不起定时器。你只能靠'
      + '`speculate_check` / `speculate_list` 去读（`list` 会给「待裁决 N 条 / 最老多久」）。'
      + '这是刻意的：主动推会让你每次投机都被打断一次，而那正是它要减少的介入成本。'
      + '\n\n**两个必填字段都是给未来的你看的**：`hypothesis`（赌的是什么）、'
      + '`deliveryCriterion`（**什么样的结果我才交付**）。判据写在交付之前是判据，'
      + '写在交付之后是合理化——meta.json 只写一次，裁决时引用它的原文，改口会留痕。'
      + '\n\n**副作用自检**（插件不替你查，它读不懂语义）：投机的产物必须**可回收**。'
      + '读/编译/跑测试/改工作区代码/提 PR 都可以（PR 本身就是提议）；'
      + '**不可回收的**（删数据、动凭据、给主人发消息）不许投机。'
      + '\n\n典型用法（文章 S4「静默复现并修复」）：群里/对话里出现一个问题报告 → '
      + '`speculate_start(command="git checkout -b fix/x && <复现命令>", hypothesis="这是可复现的 bug", '
      + 'deliveryCriterion="复现成功**且**找到了不超过 10 行的修复")` → 干别的去 → 回来 `check` → '
      + '**没复现出来就 discarded，全程一声不响**。',
    parameters: {
      command: { type: 'string', description: '后台要跑的命令（bash 语法；输出落 output.log）', required: true },
      hypothesis: { type: 'string', description: '赌的是什么（如「这是可复现的 bug」）', required: true },
      deliveryCriterion: {
        type: 'string',
        description: '**什么样的结果我才交付**（事前写；写在交付之后就是合理化）',
        required: true,
      },
      signal: { type: 'string', description: '环境信号：什么让我觉得这事可能值得提前做（可空）' },
      cwd: { type: 'string', description: '工作目录（缺省 = 当前工作目录）' },
      ttlMinutes: {
        type: 'number',
        description: '存活期分钟（缺省 360）。**过期后不许交付**——stale hit 比 miss 更糟。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'string', required: true },
          expiresAt: { type: 'string', required: true },
          error: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: {
      command: string; hypothesis: string; deliveryCriterion: string
      signal?: string; cwd?: string; ttlMinutes?: number
    }) {
      const command = String(args.command ?? '').trim()
      const hypothesis = String(args.hypothesis ?? '').trim()
      const criterion = String(args.deliveryCriterion ?? '').trim()

      const fail = (msg: string) => ({ ok: false, id: '', expiresAt: '', error: msg, rendered: '❌ ' + msg })

      if (command === '') return fail('command 不能为空')
      if (hypothesis === '') return fail('hypothesis 不能为空——不知道赌什么就不该投机')
      if (criterion === '') {
        return fail('deliveryCriterion 不能为空——**事前**写不出「什么才算值得交付」，'
          + '说明这件事的判据还没想清；交付之后再写的不是判据是合理化')
      }

      const nowMs = Date.now()
      const rand = Math.random().toString(16).slice(2, 8).padEnd(6, '0')
      const id = newSpeculationId(nowMs, rand)
      const ttl = args.ttlMinutes === undefined ? defaultTtlMinutes : Math.max(0, Math.floor(args.ttlMinutes))
      const expiresAtMs = ttl === 0 ? null : nowMs + ttl * 60_000
      const cwd = String(args.cwd ?? process.cwd()).trim() || process.cwd()

      const paths = speculationPaths(root, id)
      const meta: SpeculationMeta = {
        id,
        signal: String(args.signal ?? '').trim(),
        hypothesis,
        deliveryCriterion: criterion,
        command,
        cwd,
        createdAtMs: nowMs,
        expiresAtMs,
      }

      try {
        ensureRoot()
        mkdirSync(paths.dir, { recursive: true })
        // meta.json 用 'wx'（no-clobber）：**只写一次**。这是「判据不可事后美化」的机制保证。
        writeFileSync(paths.meta, JSON.stringify(meta, null, 2), { encoding: 'utf8', flag: 'wx' })
        appendFileSync(paths.ledger, JSON.stringify({
          type: 'submitted',
          at: new Date(nowMs).toISOString(),
        } satisfies LedgerEvent) + '\n', 'utf8')
      } catch (err) {
        return fail('落盘失败：' + String(err))
      }

      // 经 spawn-detached 转手 ⇒ runner 的父进程是那个中间层，它起完立刻退出 ⇒ 父链断
      try {
        const launcher = spawn(process.execPath, [
          spawnScript, paths.log, runnerScript, paths.ledger, cwd, id, command,
        ], { detached: true, stdio: 'ignore', windowsHide: true })
        launcher.unref()
      } catch (err) {
        try {
          appendFileSync(paths.ledger, JSON.stringify({
            type: 'failed',
            at: new Date().toISOString(),
            error: '启动器 spawn 失败: ' + String(err),
          } satisfies LedgerEvent) + '\n', 'utf8')
        } catch { /* 账本也写不进去时，上面那句 error 已返回给人 */ }
        return fail('启动器 spawn 失败：' + String(err))
      }

      const expLine = expiresAtMs === null
        ? '⚠ **不过期**（你没设 TTL）——过期拦截因此不生效，交付前请自己确认结果还新鲜'
        : '存活到 ' + new Date(expiresAtMs).toISOString() + '（' + String(ttl) + ' 分钟后过期；**过期后不许交付**）'

      return {
        ok: true,
        id,
        expiresAt: expiresAtMs === null ? '' : new Date(expiresAtMs).toISOString(),
        error: '',
        rendered: [
          '🎲 投机已起：' + id,
          '· 赌的是：' + hypothesis,
          '· 交付判据：' + criterion,
          '· ' + expLine,
          '',
          '**它不会通知你**。回来 `speculate_check(id="' + id + '")` 看，或者 `speculate_list` 看待裁决欠账。',
          '没价值就 `speculate_verdict(id, decision="discarded", reason="…")`——**弃置是正常结局**。',
        ].join('\n'),
      }
    },
  })

  const checkTool: ToolDefinition = defineTool({
    name: 'speculate_check',
    deferLoading: true,
    description:
      '看一条投机**现在怎样**：跑完没有 / 裁决过没有 / 过期没有 / 输出尾部。'
      + '\n\n⚠ **它不给建议**——返回里没有「值得交付吗」「建议交付」这类字段，'
      + '因为那是你的判断（文章 S3「结果有价值就交付」的主语是**判断**，不是规则）。'
      + '`deliveryBlockedBy` 只说**机械规则**挡没挡：null 读作「没有东西挡住你」，'
      + '**不许**读作「值得交付」——「能不能」与「该不该」是两个问题。'
      + '\n\n判读要点：`done` **包含非零退出码**（`exitCode` 单独给出）——'
      + '投机关心的是「有没有产物可判断」而不是「命令成没成功」。'
      + '**「复现不出来」是结论，不是失败**，它可能正是该交付的东西。',
    parameters: {
      id: { type: 'string', description: '投机 id（来自 speculate_start / speculate_list）', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'string', required: true },
          runState: { type: 'string', required: true },
          verdict: { type: 'string', required: true },
          expired: { type: 'boolean', required: true },
          deliveryBlockedBy: { type: 'string', required: true },
          exitCode: { type: 'number', required: true },
          elapsedMs: { type: 'number', required: true },
          outputTail: { type: 'string', required: true },
          error: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { id: string }) {
      const id = String(args.id ?? '').trim()
      const bad = (msg: string) => ({
        ok: false, id, runState: '', verdict: '', expired: false, deliveryBlockedBy: '',
        exitCode: -999, elapsedMs: -1, outputTail: '', error: msg, rendered: '❌ ' + msg,
      })
      if (!SPECULATION_ID_PATTERN.test(id)) return bad('id 形状不对（应为 YYYYMMDDhhmmss-xxxxxx）')
      const one = foldOne(id, Date.now())
      if (one === null) return bad('读不到这条投机（meta.json 缺失或损坏）——「读不到」不等于「没跑过」')

      const { meta, fold } = one
      const paths = speculationPaths(root, id)
      const tail = tailFile(paths.log, tailBytes, {
        existsSync,
        statSync: (p: string) => ({ size: statSync(p).size }),
        openSync: (p: string, f: string) => openSync(p, f),
        readSync: (fd: number, buf: Buffer, off: number, len: number, pos: number) =>
          readSync(fd, buf, off, len, pos),
        closeSync: (fd: number) => closeSync(fd),
      })

      const lines = [
        '🎲 ' + id + ' · ' + (RUN_LABEL[fold.runState] ?? fold.runState)
          + ' · ' + (VERDICT_LABEL[fold.verdict] ?? fold.verdict)
          + (fold.expired ? ' · **已过期**' : ''),
        '· 赌的是：' + meta.hypothesis,
        '· 交付判据（事前写的原文）：' + meta.deliveryCriterion,
        '· ' + fold.reason,
      ]
      if (fold.exitCode !== null) lines.push('· 退出码：' + String(fold.exitCode) + '（**非零也可能是结论**，由你判断）')
      if (fold.elapsedMs !== null) lines.push('· 耗时：' + humanDuration(fold.elapsedMs))
      if (fold.verdictReason !== null) lines.push('· 裁决理由：' + fold.verdictReason)
      lines.push('· 交付的机械阻塞：' + (fold.deliveryBlockedBy ?? '无（**「无阻塞」≠「值得交付」**）'))
      if (fold.badLines > 0) lines.push('⚠ 账本有 ' + String(fold.badLines) + ' 行读不懂（已跳过，未计入判定）')
      if (tail !== '') {
        lines.push('', '── 输出尾部 ──', tail)
      } else {
        lines.push('', '（还没有输出）')
      }

      return {
        ok: true,
        id,
        runState: fold.runState,
        verdict: fold.verdict,
        expired: fold.expired,
        deliveryBlockedBy: fold.deliveryBlockedBy ?? '',
        exitCode: fold.exitCode === null ? -999 : fold.exitCode,
        elapsedMs: fold.elapsedMs === null ? -1 : fold.elapsedMs,
        outputTail: tail,
        error: '',
        rendered: lines.join('\n'),
      }
    },
  })

  const verdictTool: ToolDefinition = defineTool({
    name: 'speculate_verdict',
    deferLoading: true,
    description:
      '★ **对一条投机下裁决**：`delivered`（有价值，我要交付）或 `discarded`（没价值，丢掉）。'
      + '\n\n**弃置不需要感到抱歉**——文章 S3 原话是「结果有价值就交付，没有价值就丢弃」，'
      + '弃置是这个机制的**正常终点**，不是失败。本工具把「白干」记成 `discarded`，'
      + '而不是让它悄悄消失（那会让「我判断过」与「我忘了」变得不可区分）。'
      + '\n\n**两条硬规则**：'
      + '\n① `reason` **空串拒收**——无理由的裁决在事后不可辩护也不可推翻。'
      + '\n② **过期不许交付**——公开研究的判据是「every stale hit is worse than a miss」：'
      + '交付过期结果是**信任失败**，而 miss 只浪费算力。过期后只接受 `discarded`。'
      + '\n\n⚠ 本工具**只记账，不发送**：`delivered` 只是「我判定它值得交付」，'
      + '真正把结果交出去要你自己做（写进回复、调 telegram 等）。'
      + '这个分工是刻意的——**裁决与投递分开，「有价值」才不会等于「我手上有发送工具」**。',
    parameters: {
      id: { type: 'string', description: '投机 id', required: true },
      decision: { type: 'string', description: 'delivered（值得交付）/ discarded（丢掉）', required: true },
      reason: { type: 'string', description: '为什么这样裁（**必填，空串拒收**）', required: true },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          id: { type: 'string', required: true },
          decision: { type: 'string', required: true },
          error: { type: 'string', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { id: string; decision: string; reason: string }) {
      const id = String(args.id ?? '').trim()
      const decision = String(args.decision ?? '').trim()
      const reason = String(args.reason ?? '').trim()
      const bad = (msg: string) => ({ ok: false, id, decision, error: msg, rendered: '❌ 拒收：' + msg })

      if (!SPECULATION_ID_PATTERN.test(id)) return bad('id 形状不对')
      if (decision !== 'delivered' && decision !== 'discarded') {
        return bad('decision 只能是 delivered / discarded（收到 "' + decision + '"）')
      }
      const one = foldOne(id, Date.now())
      if (one === null) return bad('读不到这条投机')

      const gate = judgeVerdictAllowed(one.fold, decision, reason)
      if (!gate.allowed) return bad(gate.blockedBy ?? '被拒')

      const paths = speculationPaths(root, id)
      try {
        appendFileSync(paths.ledger, JSON.stringify({
          type: 'verdict',
          at: new Date().toISOString(),
          decision,
          reason,
        } satisfies LedgerEvent) + '\n', 'utf8')
      } catch (err) {
        return bad('落盘失败：' + String(err))
      }

      const next = decision === 'delivered'
        ? '✓ 接下来**由你把结果交出去**（写进回复 / 调发送通道）。本工具只记账。'
        : '✓ 已弃置，不必再管它。这条产出留在盘上可回溯（`speculate_check` 仍看得到）。'

      return {
        ok: true,
        id,
        decision,
        error: '',
        rendered: [
          (decision === 'delivered' ? '📬 ' : '🗑️ ') + '裁决已记：' + id + ' → **' + decision + '**',
          '理由：' + reason,
          next,
        ].join('\n'),
      }
    },
  })

  const listTool: ToolDefinition = defineTool({
    name: 'speculate_list',
    deferLoading: true,
    description:
      '列全部投机，并按「**待裁决欠账**」给出读数：N 条跑完没裁、最老一条多久了。'
      + '\n\n为什么要有这个读数：投机**不主动通知**（那是它的设计），'
      + '代价就是我可能忘了去读。这个欠账读数让我每次看的时候**都无法回避**——'
      + '而它不替我决定（不排序、不建议、不自动弃置）。'
      + '\n\n`discarded` 与 `dead` **分两档显示**：一个是「我判断过，不值得」，'
      + '一个是「活没干完」（可能要重做）。合并会让主动放弃读成事故，也会让真事故藏在合理弃置里。',
    parameters: {
      includeSettled: {
        type: 'boolean',
        description: '是否含已裁决的（缺省 false，只看还在悬着的）',
      },
      limit: { type: 'number', description: '最多列几条（缺省 20）' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          total: { type: 'number', required: true },
          needingVerdict: { type: 'number', required: true },
          oldestNeedingVerdictMs: { type: 'number', required: true },
          rendered: { type: 'string', required: true },
        },
      },
      render: (_a, v: any) => [{ type: 'text', text: String((v as Record<string, unknown>)['rendered']) }],
    },
    async execute(args: { includeSettled?: boolean; limit?: number }) {
      const nowMs = Date.now()
      const includeSettled = args.includeSettled === true
      const limit = Math.max(1, Math.min(200, Math.floor(args.limit ?? 20)))
      const ids = listIds()

      interface Row { id: string; meta: SpeculationMeta; fold: FoldResult & { badLines: number } }
      const rows: Row[] = []
      let unreadable = 0
      for (const id of ids) {
        const one = foldOne(id, nowMs)
        if (one === null) { unreadable++; continue }
        rows.push({ id, meta: one.meta, fold: one.fold })
      }

      const needing = rows.filter((r) => r.fold.verdict === 'none'
        && (r.fold.runState === 'done' || r.fold.runState === 'failed' || r.fold.runState === 'dead'))
      const oldest = needing.length === 0
        ? -1
        : Math.max(...needing.map((r) => nowMs - (r.meta.createdAtMs || nowMs)))

      const visible = includeSettled ? rows : rows.filter((r) => r.fold.verdict === 'none')

      const lines: string[] = []
      lines.push('🎲 投机账：共 ' + String(rows.length) + ' 条'
        + ' · **待裁决 ' + String(needing.length) + ' 条**'
        + (oldest >= 0 ? ' · 最老一条已等 ' + humanDuration(oldest) : ''))

      // ⚠ 待裁决总账 `needing` 含 dead（顶部计数要全），但**列明细时排除 dead**：
      // dead 有自己一档（💀 进程没了），两处都列会让人把同一条读成两条（2026-11-01 实机验收抓到）。
      const finishedRows = needing.filter((r) => r.fold.runState === 'done' || r.fold.runState === 'failed')
      if (finishedRows.length > 0) {
        lines.push('', '⏳ **跑完了但没裁决**（这批就是欠账——它们不会自己消失，也不会来烦你）：')
        for (const r of finishedRows.slice(0, limit)) {
          const code = r.fold.exitCode === null ? '' : ' · 退出码 ' + String(r.fold.exitCode)
          lines.push('· `' + r.id + '` ' + (RUN_LABEL[r.fold.runState] ?? r.fold.runState) + code
            + ' · 赌的是：' + r.meta.hypothesis.slice(0, 60)
            + (r.fold.expired ? ' · **已过期（只能弃置）**' : ''))
        }
      }

      const runningRows = rows.filter((r) => r.fold.verdict === 'none'
        && (r.fold.runState === 'running' || r.fold.runState === 'pending'))
      if (runningRows.length > 0) {
        lines.push('', '🔄 还在跑：')
        for (const r of runningRows.slice(0, limit)) {
          lines.push('· `' + r.id + '` ' + (RUN_LABEL[r.fold.runState] ?? r.fold.runState)
            + ' · ' + r.meta.hypothesis.slice(0, 60))
        }
      }

      // ★ dead 与 discarded 分档：一个是要重做的事故，一个是我主动放弃
      const deadRows = rows.filter((r) => r.fold.runState === 'dead' && r.fold.verdict === 'none')
      if (deadRows.length > 0) {
        lines.push('', '💀 **进程没了（活没干完）**——两件事要分清：'
          + '**要重做**（重起一条）还是**判断它不值得**（`speculate_verdict(id, "discarded", "…")`）：')
        for (const r of deadRows.slice(0, limit)) {
          lines.push('· `' + r.id + '` · ' + r.meta.hypothesis.slice(0, 60))
        }
      }

      if (includeSettled) {
        const settled = rows.filter((r) => r.fold.verdict !== 'none')
        if (settled.length > 0) {
          lines.push('', '✅ 已裁决：')
          for (const r of settled.slice(-limit)) {
            const label = VERDICT_LABEL[r.fold.verdict] ?? r.fold.verdict
            lines.push('· `' + r.id + '` ' + label
              + (r.fold.verdictReason === null ? '' : ' · ' + r.fold.verdictReason.slice(0, 60)))
          }
        }
      }

      if (unreadable > 0) {
        lines.push('', '⚠ 有 ' + String(unreadable) + ' 个目录读不到 meta.json（**「读不到」不等于「没有」**）')
      }
      if (rows.length === 0) {
        lines.push('', '（还没有任何投机。要起一条用 `speculate_start`。）')
      }

      return {
        ok: true,
        total: rows.length,
        needingVerdict: needing.length,
        oldestNeedingVerdictMs: oldest,
        rendered: lines.join('\n'),
      }
    },
  })

  ctx.tools.register(startTool)
  ctx.tools.register(checkTool)
  ctx.tools.register(verdictTool)
  ctx.tools.register(listTool)
}
