/**
 * spawn-detached.mjs — 孤儿化启动器。**它存在的唯一理由是让 runner 脱离 web 进程树。**
 *
 * 为什么需要中间层（而不是从插件里直接 spawn runner）：
 * 插件跑在 web 进程里，直接 spawn 出来的子进程的 ParentProcessId = web 的 pid。
 * Windows 的 `taskkill /T` 沿 ParentProcessId 链遍历，于是 `daemon_restart`
 * 杀 web 时会**连带杀掉**投机执行体——而投机的整个价值就是「我干别的的时候它在跑」。
 *
 * 本文件做的三件事：
 *   1. 起 runner（detached：独立进程组）；
 *   2. 把 runner 的 stdout/stderr 接到投机日志文件（'ignore' + 文件 fd）；
 *   3. **立刻退出**（`process.exit(0)`）⇒ runner 的父进程消失，父链断掉。
 *
 * 于是 runner 成了一个孤儿：`taskkill /T` 从 web 出发沿链遍历时，
 * 走过 web → 本中间层（已死）就断了，够不到 runner。
 *
 * ⚠ 与 durable-task 的同名文件是**刻意各自独立**的，不是复制粘贴的疏忽：
 * 两个插件的生命周期语义不同（那个「必交付」、这个「可弃置」），
 * 删掉本插件不该牵动那个，反之亦然（AGENTS.md §3.4 的可重构性判据）。
 *
 * 用法：`node spawn-detached.mjs <logPath> <runnerPath> <runnerArg1> [runnerArg2...]`
 */
import { spawn } from 'node:child_process'
import { openSync, closeSync, writeSync } from 'node:fs'

const argv = process.argv.slice(2)

if (argv.length < 3) {
  process.stderr.write('spawn-detached: 用法 node spawn-detached.mjs <logPath> <runnerPath> <args...>\n')
  process.exit(2)
}

const logPath = argv[0]
const runnerPath = argv[1]
const runnerArgs = argv.slice(2)

let fd
try {
  // 'a' = 追加。多次投机若共用日志路径会串味，所以调用方给的是**每条投机自己的日志**。
  fd = openSync(logPath, 'a')
} catch (err) {
  process.stderr.write('spawn-detached: 打不开日志 ' + logPath + ': ' + String(err) + '\n')
  process.exit(3)
}

let child
try {
  child = spawn(process.execPath, [runnerPath, ...runnerArgs], {
    // detached: true ⇒ 独立进程组，本进程退出后它不会被连带
    detached: true,
    // stdio: ['ignore', fd, fd] ⇒ runner 的 stdout/stderr 直接写日志文件
    //（不是 'pipe'：pipe 需要有人读，父进程一走管道就断，输出会丢）
    stdio: ['ignore', fd, fd],
    windowsHide: true,
    env: process.env,
  })
} catch (err) {
  writeSync(2, 'spawn-detached: spawn 抛错: ' + String(err) + '\n')
  try { closeSync(fd) } catch { /* 关不掉不影响报错 */ }
  process.exit(3)
}

// 本进程不再等待 runner —— unref 后事件循环不会因这个子进程而持续
child.unref()

// 关掉**本进程**持有的那份 fd 副本；runner 继承的那份仍在，不受影响
try { closeSync(fd) } catch { /* 关不掉不影响后续 */ }

// 关键：立刻退出 ⇒ runner 的父进程消失。这一行就是「孤儿化」本身。
process.exit(0)
