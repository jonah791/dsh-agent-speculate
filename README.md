# dsh-agent-speculate

**投机执行（Speculative Execution）**：在**还不确定结果会不会被采用**时，先在后台把活干起来。
结果有价值就交付、没价值就丢弃，**未确认之前全程安静**。

来源：《Super-agent 设计探索》§3.4「提前行动」——这是该节 S1/S2/S3/S4 四个要点的落地实现。

## 它补的是哪个缺口

| 现有载体 | 默认结局 | 缺的那一半 |
|---|---|---|
| `durable_task` | 活提交了 ⇒ **必须**收结果 | 没有「判断它不值得做」的出口 |
| `run_in_background` | 跑完 ⇒ **必然**通知 | 「通知」本身是成本，投机要的恰恰是不通知 |
| `taskboard` | pending/claimed/blocked | 没有「弃置」这一档 |

⇒ 三者都预设「这件事得做」。而投机的**前提**是：**它可能根本不值得做**。

**本插件把「白干」变成一等公民**——弃置不是失败，是一个正常结局。

## 四个工具

| 工具 | 意图 |
|---|---|
| `speculate_start(command, hypothesis, deliveryCriterion, …)` | 赌一个可能不值得做的活（**不通知任何人**） |
| `speculate_check(id)` | 看一次投机现在怎样（**不给建议**） |
| `speculate_verdict(id, decision, reason)` | 落一次交付/弃置裁决（**理由必填**） |
| `speculate_list()` | 看全部投机与**待裁决欠账** |

## 三条结构约束

1. **`speculate_check` 没有 verdict / recommendation 字段**——字段的位置就是一次授权。
2. **`speculate_verdict` 的 `reason` 空串拒收**——无理由的裁决在事后不可辩护也不可推翻。
3. **过期不许交付**（`delivered` 被拒，`discarded` 放行）——公开研究的判据是
   「**every stale hit is worse than a miss**」：交付过期结果是**信任失败**，miss 只浪费算力。

## 典型用法：S4「静默复现并修复」

```
speculate_start(
  command="git checkout -b fix/repro && <复现命令>",
  hypothesis="这是可复现的 bug",
  deliveryCriterion="复现成功 且 找到了不超过 10 行的修复",
  signal="主人在对话里提到这个报错"
)
→ 干别的去（它不打扰你）
→ speculate_check(id)  ← 回来自己看
→ 没复现出来 ⇒ speculate_verdict(id, "discarded", "三次尝试均无法复现，可能是环境差异")
   全程一声不响。
```

## 安装

```yaml
# cordis.patch.yml
- id: agent-speculate
  name: dsh-agent-speculate
  config:
    speculationsRoot: 'E:\alice\.dsh\speculations'
```

## 已知边界（如实标注）

- **不检查命令内容**：它读不懂语义，硬编码黑名单是自欺。「副作用必须可回收」靠写命令时的自检，
  机制只保证那条命令被**永久记下来**（`meta.json` 用 no-clobber 只写一次）。
- **没有定期提醒**：跑完不通知、不进上下文。代价是我可能忘了读——出口是 `speculate_list`
  的「待裁决 N 条 / 最老多久」读数。
- **只记账不发送**：`delivered` 只是「我判定它值得交付」，真正交出去要自己调发送通道。
  这个分工是刻意的——**裁决与投递分开，「有价值」才不会等于「我手上有发送工具」**。

## 文档

完整语义（状态机、与相邻概念的分工、验收判据 A1-A8）见 [`docs/semantic.md`](docs/semantic.md)。
