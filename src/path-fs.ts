/**
 * path-fs.ts — 路径、进程探活、读文件尾：**只依赖 node 内建，不 import 任何 DSH 宿主包**。
 *
 * 分层理由（从 durable-task 学来的教训）：把探活/读文件写在 index.ts 里，
 * 而 index.ts 顶部 import 了 `@deepseek-ai/cordis` / `@deepseek-ai/dsh-tools`，
 * 测试一 import `lib/index.js` 就报「找不到宿主包」。
 * ⇒ **能让判据离线跑的那条线，才是真的能验的线。**
 */

/** 投机根目录的解析所需配置（只取用到的字段，不引入 schemastery 依赖）。 */
export interface SpeculationsRootConfig {
  /** 非空则直接用；空串 ⇒ `<DSH_HOME>/speculations`，DSH_HOME 缺省 `~/.dsh`。 */
  speculationsRoot: string
}

/** 投机根目录：配置优先，其次 DSH_HOME。 */
export function resolveSpeculationsRoot(
  config: SpeculationsRootConfig,
  env: { DSH_HOME?: string },
  home: string,
): string {
  if (config.speculationsRoot.trim() !== '') return config.speculationsRoot.trim().replace(/\\/g, '/')
  const root = env.DSH_HOME !== undefined && env.DSH_HOME.trim() !== '' ? env.DSH_HOME.trim() : home + '/.dsh'
  // 统一正斜杠：Windows 上 DSH_HOME 带反斜杠，混拼会产出 `E:\alice\.dsh/speculations`
  return (root + '/speculations').replace(/\\/g, '/')
}

/**
 * pid 存活**三态**探测。
 *
 * `process.kill(pid, 0)` 不投递信号，只做存在性检查：
 *   - 成功 ⇒ 存在且有权限 ⇒ **true**
 *   - ESRCH ⇒ 无此进程 ⇒ **false**
 *   - EPERM ⇒ 进程存在但没权限操作它 ⇒ 仍是 **true**（当成 false 是误杀）
 *   - 其他 ⇒ **null**（不猜）
 *
 * `pid === undefined` ⇒ null，**不是 false**——「账本没记 pid」与「进程没了」是两件事。
 */
export function probePid(pid: number | undefined): boolean | null {
  if (pid === undefined) return null
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    const code = (err as { code?: string }).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    return null
  }
}

/**
 * 读文件**尾部**最多 maxBytes 字节。
 *
 * 大日志（几十 MB 的构建日志是常态）不能全读进上下文，而**尾部才是「现在怎样了」**。
 * 文件不存在 / 读失败一律返回空串——check 不该因为日志缺失而失败，**账本才是真相来源**。
 */
export function tailFile(path: string, maxBytes: number, fs: {
  existsSync(p: string): boolean
  statSync(p: string): { size: number }
  openSync(p: string, flags: string): number
  readSync(fd: number, buf: Buffer, off: number, len: number, pos: number): number
  closeSync(fd: number): void
}): string {
  if (!fs.existsSync(path)) return ''
  let fd: number | undefined
  try {
    const size = fs.statSync(path).size
    if (size === 0) return ''
    const start = Math.max(0, size - Math.max(0, maxBytes))
    const len = size - start
    const buf = Buffer.allocUnsafe(len)
    fd = fs.openSync(path, 'r')
    fs.readSync(fd, buf, 0, len, start)
    return buf.toString('utf8')
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch { /* 关不掉不影响读数 */ }
    }
  }
}

/** 一次投机的磁盘布局。目录化而非单文件：元数据、账本、日志要能分开读。 */
export interface SpeculationPaths {
  dir: string
  meta: string
  ledger: string
  log: string
}

/** 投机目录下的三个固定落点。 */
export function speculationPaths(root: string, id: string): SpeculationPaths {
  const dir = root + '/' + id
  return { dir, meta: dir + '/meta.json', ledger: dir + '/ledger.jsonl', log: dir + '/output.log' }
}

/**
 * 读 JSONL 账本为事件数组。
 *
 * **坏行不抛错**：跳过并计数（由调用方决定要不要响）。
 * 「读不到」与「为空」严格区分：文件不存在 ⇒ `{ events: [], badLines: 0, missing: true }`。
 */
export function readLedger(path: string, fs: {
  existsSync(p: string): boolean
  readFileSync(p: string, enc: string): string
}): { events: unknown[]; badLines: number; missing: boolean } {
  if (!fs.existsSync(path)) return { events: [], badLines: 0, missing: true }
  let text: string
  try {
    text = fs.readFileSync(path, 'utf8')
  } catch {
    return { events: [], badLines: 0, missing: true }
  }
  const events: unknown[] = []
  let badLines = 0
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (t === '') continue
    try {
      events.push(JSON.parse(t))
    } catch {
      badLines++
    }
  }
  return { events, badLines, missing: false }
}
