/**
 * speculation.test.mjs — 投机的**判据层**离线验收（零宿主依赖，`node --test` 直接跑）。
 *
 * 风格：每条测试都带**尸体样本**（喂一个已知坏的账本，证明它会拦）——
 * 「恒为空的输出不是证据」，也不许出现「这条测过了」却从没喂过坏样本的情况。
 *
 * 判据分两组：
 *   A. 状态折叠（runState / verdict / expired / deliveryBlockedBy）
 *   B. 裁决准入（judgeVerdictAllowed 的两条硬规则）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  foldSpeculation, judgeVerdictAllowed, newSpeculationId, SPECULATION_ID_PATTERN, parseAt,
} from '../lib/speculation.js'

const T0 = Date.parse('2026-11-01T00:00:00.000Z')
const iso = (ms) => new Date(ms).toISOString()

/** 收缩助手：只给关心的字段，其余走缺省。 */
function fold(events, opts = {}) {
  return foldSpeculation(events, { pidAlive: null, nowMs: T0 + 60_000, ...opts })
}

// ————————————————— A. 状态折叠 —————————————————

test('A1 空账本 ⇒ unknown，且不可交付', () => {
  const r = fold([])
  assert.equal(r.runState, 'unknown')
  assert.equal(r.verdict, 'none')
  assert.equal(r.deliveryBlockedBy, '账本不可追溯（无 submitted）')
  assert.match(r.reason, /没有 submitted/)
})

test('A2 只有 submitted ⇒ pending，且不可交付', () => {
  const r = fold([{ type: 'submitted', at: iso(T0) }])
  assert.equal(r.runState, 'pending')
  assert.equal(r.deliveryBlockedBy, '还没跑完（pending）')
})

test('A3 submitted 超时仍无 started ⇒ dead（启动失败），不是 pending', () => {
  const r = fold([{ type: 'submitted', at: iso(T0) }], { nowMs: T0 + 90_000, pendingTimeoutMs: 60_000 })
  assert.equal(r.runState, 'dead')
  assert.match(r.reason, /启动失败/)
})

test('A4 未超时时不许判 dead（阈值是边界，不是装饰）', () => {
  const r = fold([{ type: 'submitted', at: iso(T0) }], { nowMs: T0 + 30_000, pendingTimeoutMs: 60_000 })
  assert.equal(r.runState, 'pending')
})

test('★ A5 已 starts + 进程活着 ⇒ running', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
  ], { pidAlive: true })
  assert.equal(r.runState, 'running')
  assert.equal(r.liveness, 'alive')
})

test('★ A6 已 started + 进程没了 ⇒ dead（活没干完），不是 failed', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
  ], { pidAlive: false })
  assert.equal(r.runState, 'dead')
  // 关键区分：dead ≠ failed。dead 的说明必须能读出「活没干完」
  assert.match(r.reason, /进程已不在/)
})

test('★ A7 探不了（pidAlive=null）⇒ 按 running 报，**不猜死**', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
  ], { pidAlive: null })
  assert.equal(r.runState, 'running')
  assert.equal(r.liveness, 'unknown')
  assert.match(r.reason, /未知/)
})

test('★ A8 done：退出码 0 ⇒ 可交付（无机械阻塞）', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
    { type: 'finished', at: iso(T0 + 5000), exitCode: 0, durationMs: 4000 },
  ], { pidAlive: false })
  assert.equal(r.runState, 'done')
  assert.equal(r.exitCode, 0)
  assert.equal(r.elapsedMs, 5000)
  assert.equal(r.deliveryBlockedBy, null) // 「无阻塞」≠「值得交付」，但机械上不挡
})

test('★★ A9 done 包含非零退出码——「复现不出来」也是结论，不许压成 failed', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
    { type: 'finished', at: iso(T0 + 5000), exitCode: 1, durationMs: 4000 },
  ])
  // 这正是本插件与 durable_task 的分野：投机关心「有没有产物可判断」，
  // 不关心「命令成没成功」。若这里返回 failed，S4 的「复现不出来」会被读成「我干砸了」
  assert.equal(r.runState, 'done')
  assert.equal(r.exitCode, 1)
  assert.match(r.reason, /非零不等于没产出/)
})

test('A10 执行体报 failed ⇒ failed（有错误说明，与 dead 区分）', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
    { type: 'failed', at: iso(T0 + 2000), error: '命令无法启动: ENOENT' },
  ])
  assert.equal(r.runState, 'failed')
  assert.match(r.reason, /ENOENT/)
})

test('A11 坏行（未知 type）计入 badLines，但不影响判定', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
    { type: 'finished', at: iso(T0 + 5000), exitCode: 0 },
    { type: 'annotated', at: iso(T0 + 6000) }, // 闭集外
    { type: 'verdict' }, // 形状残缺但 type 合法 ⇒ 算可识别
  ])
  assert.equal(r.badLines, 1)
  assert.equal(r.runState, 'done')
})

test('A12 verdict 与运行事件正交：裁决后仍能读到最后运行状态', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
    { type: 'finished', at: iso(T0 + 5000), exitCode: 0 },
    { type: 'verdict', at: iso(T0 + 9000), decision: 'discarded', reason: '不是 bug，是用法问题' },
  ])
  assert.equal(r.runState, 'done')
  assert.equal(r.verdict, 'discarded')
  assert.equal(r.verdictReason, '不是 bug，是用法问题')
})

test('A13 verdict 的 decision 不是 delivered ⇒ 一律读作 discarded（不猜第三种）', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'verdict', at: iso(T0 + 9000), decision: 'maybe', reason: 'x' },
  ])
  assert.equal(r.verdict, 'discarded')
})

// ————————————————— 过期（stale hit 比 miss 更糟） —————————————————

test('★ B1 未过期 ⇒ expired=false，无阻塞', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'finished', at: iso(T0 + 1000), exitCode: 0 },
  ], { expiresAtMs: T0 + 60_000, nowMs: T0 + 30_000 })
  assert.equal(r.expired, false)
  assert.equal(r.deliveryBlockedBy, null)
})

test('★★ B2 已过期 ⇒ deliveryBlockedBy 指名过期（**拒绝，不是警告**）', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'finished', at: iso(T0 + 1000), exitCode: 0 },
  ], { expiresAtMs: T0 + 60_000, nowMs: T0 + 90_000 })
  assert.equal(r.expired, true)
  assert.match(r.deliveryBlockedBy, /已过期/)
  assert.match(r.deliveryBlockedBy, /stale hit 比 miss 更糟/)
})

test('B3 不设过期（null）⇒ expired 恒 false，但「不过期」不等于「新鲜」', () => {
  const r = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'finished', at: iso(T0 + 1000), exitCode: 0 },
  ], { expiresAtMs: null, nowMs: T0 + 999_999_999 })
  assert.equal(r.expired, false)
  assert.equal(r.deliveryBlockedBy, null)
})

// ————————————————— 裁决准入 —————————————————

const doneFold = () => fold([
  { type: 'submitted', at: iso(T0) },
  { type: 'started', at: iso(T0 + 1000), pid: 1234 },
  { type: 'finished', at: iso(T0 + 5000), exitCode: 0 },
])

test('★★ C1 空理由 ⇒ 拒收（含纯空白）', () => {
  for (const reason of ['', '   ', '\n\t ']) {
    const g = judgeVerdictAllowed(doneFold(), 'discarded', reason)
    assert.equal(g.allowed, false, '空白理由必须被拒：' + JSON.stringify(reason))
    assert.match(g.blockedBy, /理由为空/)
  }
})

test('★ C2 理由有内容 ⇒ 放行', () => {
  const g = judgeVerdictAllowed(doneFold(), 'delivered', '复现成功且修复是 3 行改动')
  assert.equal(g.allowed, true)
  assert.equal(g.blockedBy, null)
})

test('★ C3 已裁决 ⇒ 不能再裁（一次投机只裁一次）', () => {
  const f = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'finished', at: iso(T0 + 1000), exitCode: 0 },
    { type: 'verdict', at: iso(T0 + 2000), decision: 'discarded', reason: '先弃一次' },
  ])
  const g = judgeVerdictAllowed(f, 'delivered', '后来觉得有价值')
  assert.equal(g.allowed, false)
  assert.match(g.blockedBy, /已裁决过/)
})

test('★★ C4 过期后 delivered ⇒ 拒（这是 stale hit 的硬门）', () => {
  const f = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'finished', at: iso(T0 + 1000), exitCode: 0 },
  ], { expiresAtMs: T0 + 60_000, nowMs: T0 + 90_000 })
  const g = judgeVerdictAllowed(f, 'delivered', '结果看着还行')
  assert.equal(g.allowed, false)
  assert.match(g.blockedBy, /已过期/)
})

test('★ C5 过期后 discarded ⇒ **放行**（弃置任何时刻都可以）', () => {
  const f = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'finished', at: iso(T0 + 1000), exitCode: 0 },
  ], { expiresAtMs: T0 + 60_000, nowMs: T0 + 90_000 })
  const g = judgeVerdictAllowed(f, 'discarded', '太久了，早没用了')
  assert.equal(g.allowed, true)
})

test('★ C6 还在跑 ⇒ delivered 拒（没产物可交付）', () => {
  const f = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
  ], { pidAlive: true })
  const g = judgeVerdictAllowed(f, 'delivered', '应该快好了')
  assert.equal(g.allowed, false)
  assert.match(g.blockedBy, /还没跑完/)
})

test('★ C7 dead ⇒ delivered 拒（活没干完，没有可交付的产物）', () => {
  const f = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
  ], { pidAlive: false })
  const g = judgeVerdictAllowed(f, 'delivered', '试一下')
  assert.equal(g.allowed, false)
  assert.match(g.blockedBy, /进程已死/)
})

test('★ C8 dead ⇒ discarded **放行**（判断它不值得，不需要产物）', () => {
  const f = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'started', at: iso(T0 + 1000), pid: 1234 },
  ], { pidAlive: false })
  const g = judgeVerdictAllowed(f, 'discarded', '进程都没了，不等了')
  assert.equal(g.allowed, true)
})

test('★ C9 failed ⇒ delivered 也可放行：「跑失败了」本身可能是要交付的结论', () => {
  // 设计判断：failed = 执行体报了错（有输出可看），不是「没产物」。
  // 「我试了，命令起不来，原因是 X」是可以交付的结论。
  const f = fold([
    { type: 'submitted', at: iso(T0) },
    { type: 'failed', at: iso(T0 + 1000), error: '命令无法启动: ENOENT' },
  ])
  const g = judgeVerdictAllowed(f, 'delivered', '起不来的原因本身值得报告')
  assert.equal(g.allowed, true)
})

test('★ C10 unknown（无 submitted）⇒ delivered 拒', () => {
  const g = judgeVerdictAllowed(fold([]), 'delivered', '不知道哪来的')
  assert.equal(g.allowed, false)
  assert.match(g.blockedBy, /不可追溯/)
})

// ————————————————— D. id 与解析 —————————————————

test('D1 id 形状：14 位时间 + 6 位十六进制', () => {
  const id = newSpeculationId(T0, 'ab12cd')
  assert.match(id, SPECULATION_ID_PATTERN)
  assert.equal(id, '20261101000000-ab12cd')
})

test('★ D2 非法 id 不匹配（会拼进路径 ⇒ 这是路径穿越防线）', () => {
  for (const bad of ['../../etc/passwd', '2026110100000-ab12cd', '20261101000000-ab12c', '20261101000000-AB12CD', '']) {
    assert.equal(SPECULATION_ID_PATTERN.test(bad), false, '不该通过：' + bad)
  }
})

test('D3 parseAt：不可解析返回 null，不抛错不猜', () => {
  assert.equal(parseAt(undefined), null)
  assert.equal(parseAt(''), null)
  assert.equal(parseAt('not-a-date'), null)
  assert.equal(parseAt('2026-11-01T00:00:00.000Z'), T0)
})
