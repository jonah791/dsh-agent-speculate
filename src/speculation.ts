/**
 * speculation.ts — 投机执行的**纯函数**层（无 IO、无时钟、无进程操作）。
 *
 * 为什么抽成纯的：这里的每一条判定错了，都会以「判断」的样子骗人。
 * 最坏的两种：
 *   - 把 `dead` 报成 `running` ⇒ 我以为还有活在跑，既不收也不弃；
 *   - 把「过期结果」判成可交付 ⇒ 交付出去的是一个**信任失败**（stale hit 比 miss 更糟）。
 *
 * 抽出来之后，每条分支都能用尸体样本离线验（见 tests/speculation.test.mjs）。
 *
 * ⚠ 这一层**不做价值判断**。它只回答「跑完了没有 / 裁决过没有 / 过期没有 /
 * 有没有机械规则挡住交付」。**「这个结果值不值得交付」永远不问这里**——
 * 字段的位置就是一次授权，这里一旦长出 `shouldDeliver`，S3 要求的「由主体判断」
 * 就会静默消失，而系统照常工作、没有任何东西会报错。
 */

/** 账本里允许的事件类型。**闭集**：未知类型按坏行计入 badLines，不猜语义。 */
export type LedgerEventType = 'submitted' | 'started' | 'finished' | 'failed' | 'verdict'

/** 一条账本记录。除 type 外全部可选——缺字段是常态，判定要能容。 */
export interface LedgerEvent {
  type: LedgerEventType
  /** ISO 时刻。不可解析时**不参与**超时与过期判定（宁可漏报，不误报）。 */
  at?: string
  /** `started` 带：执行体 pid。缺了表示「不知道」，不表示「死了」。 */
  pid?: number
  /** `finished` 带：退出码。**任何退出码都是「跑完了」**——见 RunState 注释。 */
  exitCode?: number
  /** `finished` / `failed` 带：耗时毫秒。 */
  durationMs?: number
  /** `failed` / `verdict(discarded)` 带：错误说明或弃置理由。 */
  error?: string
  /** `verdict` 带：裁决结果。 */
  decision?: 'delivered' | 'discarded'
  /** `verdict` 带：**裁决理由（必填）**。空理由的裁决不是裁决。 */
  reason?: string
}

/**
 * 运行状态。
 *
 * `done` **包含任何退出码**——包括非零。理由（S4 的核心场景）：
 * 「我在后台试了，**复现不出来**」本身就是一个有价值的结论（可能不是 bug、
 * 可能是环境差异），把它压成 `failed` 会让它读起来像「我的活干砸了」，
 * 于是我不交付它——而那恰好是最该交付的一种结论。
 * ⇒ 退出码单独给出（`exitCode`），**由人判断它意味着什么**。
 *
 * `dead` 独立于 `failed`：failed 是「跑完了但出错」（有输出可看），
 * dead 是「账本说在跑、进程没了」（活没干完）。两者下一步动作不同。
 */
export type RunState = 'unknown' | 'pending' | 'running' | 'done' | 'failed' | 'dead'

/** 裁决状态。`none` = 还没裁决（**不是**「不值得」，是「还没看」）。 */
export type VerdictState = 'none' | 'delivered' | 'discarded'

/**
 * 进程存活**三态**。单独一维、不与 runState 合并：
 * 「读不到」和「不存在」必须分开——折 true 是假活，折 false 是误杀。
 */
export type Liveness = 'alive' | 'dead' | 'unknown'

/** 折叠输入。注入 nowMs 与 pidAlive，纯函数才可离线测过期与探活分支。 */
export interface FoldOptions {
  /** pid 探活结果。null = 探不了（无 pid / 无权限 / 已回收），**不等于死**。 */
  pidAlive: boolean | null
  /** 「现在」的毫秒时刻。注入而非内部取 Date.now()。 */
  nowMs: number
  /** submitted 超过这个毫秒数仍无 started ⇒ 判 dead（启动失败）。缺省不判。 */
  pendingTimeoutMs?: number
  /**
   * 过期时刻（毫秒）。null / undefined = 不设过期（**但缺省不是不设**——
   * 插件侧会给缺省 TTL，见 semantic.md §3.3）。
   */
  expiresAtMs?: number | null
}

/** 折叠结果。`reason` 是人读的一句话，指明这个 runState 是怎么来的。 */
export interface FoldResult {
  runState: RunState
  liveness: Liveness
  verdict: VerdictState
  /** 已过期。**过期不是运行状态**，是独立的第三维。 */
  expired: boolean
  /**
   * 交付被**机械规则**阻塞的原因；null = 没有机械阻塞。
   *
   * ⚠ `null` 读作「**没有东西挡住你交付**」，**不许**读作「值得交付」。
   * 「能不能」与「该不该」是两个问题，后者永远不在这里。
   */
  deliveryBlockedBy: string | null
  /** 人读的状态说明（从 submitted 到现在怎么走过来的）。 */
  reason: string
  /** 最后一条**可识别**事件（坏行不算）。空账本为 null。 */
  last: LedgerEvent | null
  /** 最后一条事件的时刻（毫秒）；不可解析或缺时为 null。 */
  lastAtMs: number | null
  /** 从 submitted 到终态的毫秒数；未终结为 null。 */
  elapsedMs: number | null
  /** `finished` 事件带的退出码（**任何值都保留**）；无则 null。 */
  exitCode: number | null
  /** 裁决理由原文（交付或弃置时写下的那句话）；未裁决为 null。 */
  verdictReason: string | null
}

/** 解析 ISO 时刻为毫秒；不可解析返回 null（**不抛错、不猜**）。 */
export function parseAt(at: string | undefined): number | null {
  if (at === undefined || at.trim() === '') return null
  const ms = Date.parse(at)
  return Number.isFinite(ms) ? ms : null
}

/** 一条事件是否是**可识别**的类型（闭集之外的一律不算）。 */
export function isKnownEvent(ev: LedgerEvent): boolean {
  return ev.type === 'submitted' || ev.type === 'started' || ev.type === 'finished'
    || ev.type === 'failed' || ev.type === 'verdict'
}

/**
 * 把账本**折叠**成一次读数。
 *
 * 语义是「最后一条记录即当前状态」（LiteTopic 式），但**不是盲目取最后一条**：
 * `verdict` 与运行事件是两个正交维度，各自取最后一条。理由：
 * 裁决之后我又写了一条无关事件（未来可能的 `annotated`），不该让裁决消失。
 *
 * 坏行（未知 type）计入 `badLines`，**不影响**判定——但由调用方决定要不要响。
 */
export function foldSpeculation(
  events: readonly LedgerEvent[],
  opts: FoldOptions,
): FoldResult & { badLines: number } {
  const good = events.filter((ev) => isKnownEvent(ev))
  const badLines = events.length - good.length
  const last: LedgerEvent | null = good.length > 0 ? (good[good.length - 1] ?? null) : null

  // —— 各维度各自取最后一条 ——
  let submitted: LedgerEvent | undefined
  let started: LedgerEvent | undefined
  let finished: LedgerEvent | undefined
  let failed: LedgerEvent | undefined
  let verdictEv: LedgerEvent | undefined
  for (const ev of good) {
    if (ev.type === 'submitted') submitted = ev
    else if (ev.type === 'started') started = ev
    else if (ev.type === 'finished') finished = ev
    else if (ev.type === 'failed') failed = ev
    else if (ev.type === 'verdict') verdictEv = ev
  }

  const submittedAtMs = parseAt(submitted?.at)
  const nowMs = opts.nowMs

  // —— liveness（独立一维） ——
  const liveness: Liveness = opts.pidAlive === true ? 'alive' : opts.pidAlive === false ? 'dead' : 'unknown'

  // —— runState ——
  let runState: RunState
  let reason: string

  if (submitted === undefined) {
    runState = 'unknown'
    reason = '账本里没有 submitted 事件：这不是一次可追溯的投机'
  } else if (finished !== undefined) {
    // 跑完了（任何退出码）⇒ done。**非零退出码不降级**——见 RunState 注释。
    runState = 'done'
    const code = typeof finished.exitCode === 'number' ? finished.exitCode : null
    const elapsed = parseAt(finished.at) !== null && submittedAtMs !== null
      ? (parseAt(finished.at) as number) - submittedAtMs
      : null
    reason = '命令跑完了，退出码 ' + (code === null ? '未记录' : String(code))
      + (elapsed === null ? '' : '，耗时 ' + String(elapsed) + 'ms')
      + '。**退出码非零不等于没产出**——「复现不出来」也是结论，由人判断'
  } else if (failed !== undefined) {
    runState = 'failed'
    reason = '执行体报失败：' + (failed.error ?? '（无错误说明）')
  } else if (started !== undefined) {
    // 已报到、未收尾 ⇒ 看进程还在不在
    if (liveness === 'alive') {
      runState = 'running'
      reason = '执行体已报到（pid ' + String(started.pid ?? '未记录') + '）且进程存活'
    } else if (liveness === 'dead') {
      runState = 'dead'
      reason = '执行体报到过（pid ' + String(started.pid ?? '未记录') + '）但**进程已不在**：活没干完（不是跑完但失败）'
    } else {
      // 探不了 ⇒ 报 running 并标明 unknown。折 dead 会让人去重派一个可能还在跑的活。
      runState = 'running'
      reason = '执行体报到过，但 pid 探活**未知**（无 pid / 无权限 / 已回收）⇒ 按 running 报，不猜死'
    }
  } else {
    // 有 submitted 无 started ⇒ 启动阶段
    const waited = submittedAtMs === null || nowMs === null ? null : nowMs - submittedAtMs
    const timeout = opts.pendingTimeoutMs
    if (waited !== null && timeout !== undefined && waited > timeout) {
      runState = 'dead'
      reason = '提交后 ' + String(waited) + 'ms 仍未报到（超过 ' + String(timeout) + 'ms 阈值）⇒ 判启动失败'
    } else {
      runState = 'pending'
      reason = '已提交，执行体尚未报到' + (waited === null ? '' : '（已等 ' + String(waited) + 'ms）')
    }
  }

  // —— verdict ——
  const verdict: VerdictState = verdictEv === undefined
    ? 'none'
    : (verdictEv.decision === 'delivered' ? 'delivered' : 'discarded')

  // —— expired：独立的第三维 ——
  const expiresAtMs = opts.expiresAtMs
  const hasExpiry = expiresAtMs !== undefined && expiresAtMs !== null && Number.isFinite(expiresAtMs)
  const expired = hasExpiry && nowMs > (expiresAtMs as number)

  // —— 交付的机械阻塞（**只算机械规则，不算价值**） ——
  let deliveryBlockedBy: string | null = null
  if (verdict !== 'none') {
    deliveryBlockedBy = '已裁决过（' + verdict + '）——一次投机只裁一次'
  } else if (runState === 'running' || runState === 'pending') {
    deliveryBlockedBy = '还没跑完（' + runState + '）'
  } else if (runState === 'unknown') {
    deliveryBlockedBy = '账本不可追溯（无 submitted）'
  } else if (runState === 'dead') {
    deliveryBlockedBy = '进程已死，活没干完——没有可交付的产物'
  } else if (expired) {
    deliveryBlockedBy = '已过期（stale hit 比 miss 更糟：交付过期结果是信任失败）'
  }

  const exitCode = finished !== undefined && typeof finished.exitCode === 'number' ? finished.exitCode : null
  const elapsedMs = submittedAtMs !== null && finished !== undefined && parseAt(finished.at) !== null
    ? (parseAt(finished.at) as number) - submittedAtMs
    : null

  return {
    runState,
    liveness,
    verdict,
    expired,
    deliveryBlockedBy,
    reason,
    last,
    lastAtMs: last === null ? null : parseAt(last.at),
    elapsedMs,
    exitCode,
    verdictReason: verdictEv?.reason ?? null,
    badLines,
  }
}

/**
 * 裁决准入：这次 `decision` 允许吗？
 *
 * 两条硬规则：
 *  1. **空理由拒收**——一条没有理由的裁决在事后不可辩护也不可推翻。
 *  2. **过期不许交付**（但**允许**弃置）——stale hit 比 miss 更糟。
 *
 * ⚠ 本函数**不判断该不该交付**，只判断「这个动作在机械上成立吗」。
 */
export function judgeVerdictAllowed(
  fold: FoldResult,
  decision: 'delivered' | 'discarded',
  reason: string,
): { allowed: boolean; blockedBy: string | null } {
  if (reason.trim() === '') {
    return { allowed: false, blockedBy: '裁决理由为空——无理由的裁决等于把欠账藏起来' }
  }
  if (fold.verdict !== 'none') {
    return { allowed: false, blockedBy: '已裁决过（' + fold.verdict + '）——一次投机只裁一次，要改请重开一条' }
  }
  if (decision === 'delivered') {
    if (fold.deliveryBlockedBy !== null) {
      return { allowed: false, blockedBy: fold.deliveryBlockedBy }
    }
  }
  // discarded：除「已裁决」外不设阻塞——**任何时刻都可以判定它不值得**
  return { allowed: true, blockedBy: null }
}

/**
 * 生成有序 speculationId：时间前缀保证目录排序即提交顺序，随机后缀防同秒撞车。
 * `rand` 由调用方给（不在纯函数里取随机源 ⇒ 可测）。
 */
export function newSpeculationId(nowMs: number, rand: string): string {
  const iso = new Date(nowMs).toISOString() // 2026-11-01T03:02:14.123Z
  const stamp = iso.replace(/[-:]/g, '').replace('T', '').slice(0, 14) // 20261101030214
  return stamp + '-' + rand
}

/** id 的合法形状。会拼进文件路径 ⇒ 不校验就是路径穿越。 */
export const SPECULATION_ID_PATTERN = /^[0-9]{14}-[0-9a-z]{6}$/
