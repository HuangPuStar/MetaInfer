# PROV 映射：实验证据 × DAG 生长 × Git 版本

> 规范：[PROV-OVERVIEW](https://www.w3.org/TR/prov-overview/)（W3C Note, 2013-04-30）、
> [PROV-DM](https://www.w3.org/TR/prov-dm/)（Recommendation）、
> [PROV-CONSTRAINTS](https://www.w3.org/TR/prov-constraints/)（Recommendation）、
> [PROV-O](https://www.w3.org/TR/prov-o/) / [PROV-N](https://www.w3.org/TR/prov-n/)（序列化）。
>
> 本文只回答一个问题：**PROV 的证据模型怎么落到我们这套 DAG + Git 上**。
> 落地形态是一个只读导出器 `scripts/prov-export.mjs`（PROV-JSON + 4 条约束校验）。

## 1. PROV 到底规定了什么

PROV-DM 的核心只有三个类型和七条二元关系（§2.1，Table 2）：

| 概念 | 类型/关系 | 含义 |
|---|---|---|
| Entity | 类型 | "有固定方面的事物"——文件、提交、报告、数据集 |
| Activity | 类型 | "在一段时间内发生、作用于 Entity 的事"——一次运行、一次发布 |
| Agent | 类型 | 承担责任的人/软件 |
| Generation | `wasGeneratedBy(e, a)` | 实体由活动产生 |
| Usage | `used(a, e)` | 活动使用了实体 |
| Communication | `wasInformedBy(a2, a1)` | 活动之间的因果流 |
| Derivation | `wasDerivedFrom(e2, e1)` | 实体由另一实体派生 |
| Attribution | `wasAttributedTo(e, ag)` | 实体归属某 agent |
| Association | `wasAssociatedWith(a, ag, plan)` | 活动由某 agent 负责，可带 plan |
| Delegation | `actedOnBehalfOf(ag2, ag1)` | 代理关系 |

扩展结构（§2.2）里对我们最有价值的是：

- **Plan**：`Entity` 的子类型，"意图达成的步骤集合"。**我们的节点 prompt 就是 Plan**；
  Association 可以带 plan，于是"这次运行为什么这么做"有了出处。
- **Bundle**：命名的陈述集合，本身也是一个 Entity ⇒ 可以表达"**provenance 的 provenance**"
  （谁导出了这份证据、什么时候、用什么工具）。
- **Revision / Alternate / Specialization**（§5.2.2、§5.5）：同一节点的第 2 次尝试是
  revision；worktree、commit、报告是同一事物的不同表示，用 `alternateOf`。
- **Collection**（§5.6）：一次扇出的 N 个子节点，可以作为一个 collection 有其整体 provenance。

PROV-CONSTRAINTS 给的是"什么样的 provenance 才算合法"（§6）：

- **唯一性**：`key-object`（每个 entity/activity/agent 只有一条描述）、
  `unique-generation`、`unique-wasStartedBy`/`unique-wasEndedBy`；
- **时序**：`generation-precedes-usage`、`generation-within-activity`、
  `derivation-generation-generation-ordering`、`wasAssociatedWith-ordering` 等；
- **类型**：`typing`（used 的宾语必须是 entity 等）；
- **不可能**：`impossible-property-overlap`、`impossible-object-property-overlap`。

这些恰好可以当成我们 DAG 的**一致性公理**来用（见 §6）。

## 2. 我们已有的证据资产

| 现有对象 | 位置 | 证据价值 |
|---|---|---|
| 节点（prompt、successCriteria、needs、timebox） | `nodes/<prj>__<node>.json` | 实验意图（Plan） |
| 每次尝试（sessionId、model、startedAt/endedAt、usage） | `node.attempts[]` | 实际发生的活动 + 责任 agent |
| Git：`baseCommit` / `headCommit` / `branch` | `node.git` | **内容寻址的证据载体** |
| 结构化报告（summary/metrics/blockers/next） | `node.report` | 结论实体 |
| 运行记录 | `runs/*.json` | 调度层面的活动 |
| 事件流（append-only） | `events/*.json` | 审计时间线 |
| DAG WAL（seq 单调） | `wal.sqlite` | 增量游标（见 `docs/10-dag-wal.md`） |
| Profiler trace（`*.json.gz`） | 节点 worktree | 性能证据 |
| 专家/顾问/lead | runs + expert 配置 | 决策责任 |

我们**已经有的**：谁跑了、跑在哪个提交上、结论是什么、父节点是谁。
我们**缺的**（正是 PROV 提供词汇的地方）：

1. 结论与提交之间**没有显式声明**——报告只是节点字段，没写"由这次运行、从这个 base 产生"；
2. 派生关系只存在 Git 祖先链里，**没有"实验意义上的派生"**（换假设、否定结论）；
3. 责任链不完整：worker session、专家、操作者三类 agent 之间没有 delegation；
4. 没有"证据的证据"：报告的导出/汇总过程本身无记录；
5. 没有可验证的一致性规则（只有少量代码断言）。

## 3. 映射表

### 3.1 类型

| 我们的东西 | PROV | IRI 方案 | 备注 |
|---|---|---|---|
| Git 提交 | Entity (`git:Commit`) | `git:<repoId>@<sha>` | 内容寻址、不可变 ⇒ 天然适合做 Entity |
| base 提交 | Entity | `git:<repoId>@<baseSha>` | 被活动 `used` |
| 节点定义（prompt+criteria+needs+timebox） | Entity (`prov:Plan`) | `plan:<project>/<node>@<promptHash>` | `promptHash` 已存在，天然版本化 |
| 结构化报告 | Entity (`exp:Report`) | `report:<project>/<node>#<attempt>` | `prov:value` 放 metrics 摘要 |
| Profiler trace / bench JSON | Entity | `artifact:<project>/<node>/<relPath>@<sha256>` | 文件级证据 |
| 一次尝试 | Activity (`exp:Run`) | `run:<project>/<node>#<attempt>` | 有 start/end，最贴合 PROV Activity |
| 节点本身（DAG 上的计划单元） | Entity (`exp:Experiment`) | `exp:<project>/<node>` | 不是 Activity：它跨多次尝试存在 |
| 扇出（一次子节点创建） | Activity (`exp:Fanout`) | `fanout:<project>/<node>/<child>` | 由 lead/advisor 触发 |
| 合并节点创建 | Activity | `merge:<project>/<node>` | 多父 |
| worker 会话 | Agent (`prov:SoftwareAgent`) | `agent:session/<sessionId>` | 一次尝试一个 |
| 模型 | Agent 的属性 / plan | `agent:model/<provider>/<model>` | 建议作 `prov:type` 而非独立 agent，避免责任虚化 |
| 专家（advisor/lead/curator） | Agent | `agent:expert/<expertId>` | 参与 fanout/评审 |
| 操作者 | Agent (`prov:Person`) | `agent:operator/<id>` | 人工干预 |
| 导出这份 PROV 的动作 | Activity + Bundle | `bundle:<project>@<rev>` / `export:<...>` | provenance of provenance |

### 3.2 关系

| 我们的语义 | PROV 关系 | 说明 |
|---|---|---|
| headCommit 是这次运行产出的 | `wasGeneratedBy(git@head, run#k)` | 证据核心 |
| 报告是这次运行产出的 | `wasGeneratedBy(report#k, run#k)` | |
| 运行用了 base 提交 / prompt / 父报告 / 配置 | `used(run#k, git@base)`、`used(run#k, plan@hash)`、`used(run#k, report#parent)`、`used(run#k, config@rev)` | |
| 子提交从父提交派生 | `wasDerivedFrom(git@child.head, git@parent.head)` | **Git 祖先 + 实验派生同时成立** |
| 子运行受父运行启发 | `wasInformedBy(run#child, run#parent)` | DAG 边的因果语义 |
| 同一节点第 k+1 次尝试修订第 k 次 | `wasRevisionOf(git@head#k+1, git@head#k)` | 重试/升级模型 |
| 报告属于某会话 | `wasAttributedTo(report#k, agent:session/<sid>)` | |
| 运行由会话执行，按 plan 进行 | `wasAssociatedWith(run#k, agent:session/<sid>, plan@hash)` | 三元（带 plan） |
| 会话代表操作者 | `actedOnBehalfOf(agent:session/<sid>, agent:operator/<id>)` | 责任链 |
| 扇出由 lead 提议、操作者批准 | `wasAssociatedWith(fanout, agent:expert/<id>)` + `wasAttributedTo(child_plan, agent:operator)` | 决策归因 |
| 节点被取消 | `wasInvalidatedBy(exp:<node>, act:cancel)` | 我们的 `cancelled` 状态 |
| worktree / 提交 / 报告是同一对象的不同表示 | `alternateOf` / `specializationOf` | 可选，用于消歧 |
| 一次扇出的所有子节点 | `hadMember(collection:<fanout>, exp:<child>…)` | Collection |

## 4. 一个节点的 PROV-N（真实字段）

以 `n-0007`（已完成，1 次尝试，base `db3dd975…` → head `3a43598d…`）为例：

```
entity(git:repo@db3dd975…, [prov:type='git:Commit'])
entity(git:repo@3a43598d…, [prov:type='git:Commit'])
entity(plan:prj-eb229127/n-0007@<promptHash>, [prov:type='prov:Plan', prov:label="n7 · 全链装配…"])
entity(report:prj-eb229127/n-0007#1, [prov:type='exp:Report'])

activity(run:prj-eb229127/n-0007#1, 2026-11-19T14:41:09Z, 2026-11-19T14:47:34Z,
         [prov:type='exp:Run', ex:model='deepseek-flash', ex:tokens=660373])
agent(agent:session/session-33dadd52-…, [prov:type='prov:SoftwareAgent'])
agent(agent:operator/user, [prov:type='prov:Person'])

wasGeneratedBy(git:repo@3a43598d…, run:…#1, -)
wasGeneratedBy(report:…#1, run:…#1, -)
used(run:…#1, git:repo@db3dd975…, -)
used(run:…#1, plan:prj-eb229127/n-0007@<promptHash>, -)
wasAssociatedWith(run:…#1, agent:session/session-33dadd52-…, plan:prj-eb229127/n-0007@<promptHash>)
wasAttributedTo(report:…#1, agent:session/session-33dadd52-…)
actedOnBehalfOf(agent:session/session-33dadd52-…, agent:operator/user)
wasDerivedFrom(git:repo@3a43598d…, git:repo@db3dd975…)
```

子节点再加三条：`wasDerivedFrom(git@child.head, git@parent.head)`、`wasInformedBy(run#child, run#parent)`、
`used(run#child, report:parent#1)`（"我是看了父节点结论才这么做的"）。

## 5. 与 Git 版本管理的结合

关键决定：**Entity 的标识符用提交 SHA，而不是分支名或 worktree 路径。**

1. **内容寻址**：SHA 本身就是"固定方面"的证明，天然满足 PROV 对 Entity 的要求；
   分支会被移动，`dshex/<prj>/<node>` 只能算可变的别名。
2. **派生即祖先**：`wasDerivedFrom(child.head, parent.head)` 与 `git merge-base --is-ancestor`
   可互相验证——这是最强的约束（见 §6）。我们的 `createSuccessor` 已经强制
   `child.baseCommit === parent.headCommit`，正好可以作为 `derivation-generation-generation-ordering` 的实例。
3. **落盘位置**（按侵入性从低到高）：
   - **sidecar（推荐起步）**：`<DSH_HOME>/metainfer-research-lab/prov/<project>.jsonl`，
     每行一条 PROV 陈述，尾部带 `bundle` 信息；只读、可重建，不动实验仓库；
   - **git notes（可选）**：`git notes --ref=metainfer/prov add <sha>`，把该提交的 PROV 片段
     挂在提交上，`git push --notes` 可传给外部审计者，但**不改写任何树**；
   - **不推荐**：往实验仓库里写 `PROV.json` 并提交——会污染被测代码的历史，
     而且我们的实验本身就在测这个仓库。
4. **不可变性**：PROV 陈述一旦写入不再修改；节点状态变化（重试、取消）追加新陈述，
   用 `wasRevisionOf` / `wasInvalidatedBy` 表达，而不是覆盖旧陈述。这与我们的 WAL 同构：
   **WAL 记录状态变化，PROV 记录证据关系**，两者共用同一个 `seq` 游标即可增量同步。

## 6. 用 PROV-CONSTRAINTS 当 DAG 的一致性公理

| 约束（PROV-CONSTRAINTS） | 我们这边的检查 | 现状 |
|---|---|---|
| `generation-precedes-usage` | 活动使用的 base 提交必须早于 head 提交生成时间 | 可查 |
| `derivation-generation-generation-ordering` | 子 head 的生成时间晚于父 head | 可查 |
| `unique-generation` | 一次尝试只允许一个 head 提交 | 可查（`attempts[].headCommit` 唯一） |
| `wasAssociatedWith-ordering` / `wasAttributedTo-ordering` | 会话必须在该活动开始前存在 | 可查 |
| `impossible-object-property-overlap` | 同一 IRI 不能既是 entity 又是 activity | 由 IRI 前缀保证 |
| 派生无环 | `wasDerivedFrom` 图必须无环 | 与 DAG 无环同构 |

导出器里实现了前 4 条（读真实数据即可判定），后 2 条由 IRI 方案与 DAG 校验兜底。

## 7. 增量与"证据的证据"

- 每个项目一个 **Bundle**：`bundle:prj-…@<rev>`，内容是该项目所有节点的陈述；
- Bundle 自己的 provenance：`wasGeneratedBy(bundle, export:<时间戳>)`、
  `wasAttributedTo(bundle, agent:host)`，`export` 活动 `used` WAL 的 `fromSeq..toSeq`；
- 于是"这份证据是哪个版本导出的、覆盖到哪条变更"可回答——这就是 PROV 的
  provenance-of-provenance，也是审计时最先被问到的问题；
- 与 WAL 对接：`export used wal@seq` ⇒ 任何一个 bundle 都能映射回 WAL 区间，
  调度器/看板本来就用 WAL 游标，天然复用。

## 8. 落地路线

| 阶段 | 内容 | 产出 |
|---|---|---|
| P1（本次） | 只读导出器 + 4 条约束校验 + 本文档 | `scripts/prov-export.mjs` |
| P2 | Host 路由 `GET /prov?projectId=&nodeId=&format=json\|provn`，复用同一导出逻辑 | 外部系统可拉取 |
| P3 | 写入 sidecar（追加式），并由 WAL 游标驱动增量；UI 增加"证据链"tab | 证据随实验自动累积 |
| P4 | git notes 可选导出；`prov` 校验加入 CI（派生必须是祖先） | 可交付给审计方 |

## 9. 边界与风险

- **PROV 是词汇不是存储**：它不规定你怎么存、怎么查；我们的 WAL/存储继续负责查询性能。
- **Agent 粒度**：把"模型"当 agent 会让责任链虚化，建议只把 session/expert/operator 当 agent，
  模型作为活动属性（`ex:model`）。
- **时间**：PROV 的 ordering 只要求偏序；我们用的是墙钟，跨机器时需注意时钟偏差
  （实验里已有 `P50/P90` 双时钟经验，必要时记录 `prov:time` 的来源）。
- **规模**：936 节点约 8–10 条陈述/节点，全项目 < 10k 条，JSONL 完全够用；
  不需要图数据库。
- **不替代现有事件流**：`events` 是审计时间线，WAL 是状态增量，PROV 是**证据关系**，
  三者互补，不要合并成一份。

## 10. 参考

- PROV-OVERVIEW §2（文档家族）、§1 Introduction（8 条需求，含 versioning / derivation / provenance of provenance）
- PROV-DM §2.1 核心结构（Table 2）、§2.2.1.2 Plan/Association、§2.2.2 Bundle、§5.5 alternate/specialization、§5.6 Collection
- PROV-CONSTRAINTS §6.1–6.4（uniqueness / ordering / typing / impossibility），具体编号：
  Constraint 22 `key-object`、23 `key-properties`、24 `unique-generation`、
  34 `generation-within-activity`、37 `generation-precedes-usage`、
  41–42 derivation ordering、47–49 agent ordering、50 `typing`、53–54 impossibility
- `docs/09-dag-ui-shell.md`（DAG 与浮窗交互）、`docs/10-dag-wal.md`（变更日志与游标）

## 11. 实测结果（真实项目）

```
$ node scripts/prov-export.mjs --project prj-eb229127 --out /tmp/prov-all.json
prov-export: wrote /tmp/prov-all.json (3134593 bytes)   # 3.1 MB, 0.77 s

entities  3801
activities 1140
agents     940
statements 16190
constraints checked 2563, failed 0
```

单节点（`--node n-0007`）：7 个 entity、1 个 activity、2 个 agent、27 条陈述，约束全过。
PROV-N 也可输出（`--format provn`），便于人工比对。

一个真实节点的证据链（节选）：

```
entity(exp:prj-eb229127/n-0007, [prov:type="exp:Experiment", exp:status="completed"])
entity(plan:prj-eb229127/n-0007@f72f4644711c, [prov:type="prov:Plan"])
entity(git:commit/db3dd975f79f, [prov:type="git:Commit"])   # base
entity(git:commit/3a43598d237c, [prov:type="git:Commit"])   # head
activity(run:prj-eb229127/n-0007#1, 08:41:09Z, 08:47:34Z, [prov:type="exp:Run", exp:model="deepseek-flash"])
wasGeneratedBy(git:commit/3a43598d237c, run:…/n-0007#1, -)
used(run:…/n-0007#1, git:commit/db3dd975f79f, -)
wasAssociatedWith(run:…/n-0007#1, agent:session/session-33dadd52-…, plan:…/@f72f4644711c)
wasDerivedFrom(git:commit/…, git:commit/db3dd975f79f)       # git ancestry
wasDerivedFrom(git:commit/…, git:commit/<parent head>, exp:relation="experiment-successor")
wasInformedBy(run:…/n-0007#1, run:…/n-0005#1)
used(run:…/n-0007#1, report:prj-eb229127/n-0005#1, exp:role="parent-evidence")
```

结论：**用现有字段就能导出完整、合法的 PROV**，不需要给节点加新字段；
缺的只是"把这些关系写成陈述"的这一步（即 P2/P3）。

## 12. 缺口审计（真实数据，`scripts/prov-gaps.mjs`）

```
prj-eb229127 — 936 nodes, 456 parents, 480 leaves
completed 517 (55%) · cancelled 204 (22%) · failed 198 (21%) · planned 17 (2%)
```

### 12.1 有 versus 没有

| 维度 | 有 | 缺口 |
|---|---|---|
| base 提交 | 936 (100%) | — |
| head 提交 | 560 (60%) | **376 个节点没有产物提交**（198 failed + 204 cancelled 里绝大多数） |
| 报告指向它自己的 head | **0 (0%)** | 报告与提交之间**零显式链接**：`report` 只是一段字段，没写"描述的是哪个 commit" |
| 每次尝试携带 commit | **0 / 691** | 提交只记在节点上；一旦有重试就无法按尝试归属 |
| 每次尝试携带报告 | **0 / 691** | 同上 |
| 尝试的起止/会话 | 689/691、691/691 | — |
| 结构化报告 | 516 (55%) | 失败节点 **0% 有报告**（198 个全空） |
| 报告质量（有报告的 516 中） | metrics 99% · reproduce 99% · next 99% · 引用 sha 91% · 引用结果文件 99% | 引用的是**自由文本**，不可解析、不可校验 |
| 封存 tag | 512 / 936 (55%) | 与 sealedAt(511) 基本一致；**tag 上没有 PROV 注解** |
| worktree | 718 (77%) | 218 个节点 worktree 已不在，历史证据无法就地复现 |
| 多父（join）节点 | **148 (16%)** | 之前的导出只用了 `parentId`，**丢掉了一半血缘**（已修，见 12.3） |
| 每次尝试记录 | 691 次 / 936 节点 | **重试次数 0**：从未真正重跑过同一节点，`wasRevisionOf` 目前无实例 |
| 责任（createdBy） | user 193 · lab-lead 737 · advisor 5 | 79% 的节点由 lab-lead 自动派生，**没有记录"基于什么证据"派生**；专家/lead 的 1819 条 run 只有 179 条关联到节点 |
| 性能证据（trace） | **0** | 936 节点、718 worktree，`*.json.gz` 为 0；所有性能结论只有报告里的一段文字 |
| 模型 | attempts 里有 model | 节点级 `modelResolved` **0%** |

### 12.2 六类缺口（按影响排序）

1. **失败不是证据**（198 failed，0 报告、43 有提交）
   21% 的 DAG 是"红灯"，但我们没有记录它**为什么红**（无报告、无 trace、无 termination 的 32 个）。
   PROV 里这属于"缺少 generation 的 activity"——活动发生了，但没产出任何 entity。
   修复不是加 PROV 字段，而是**要求失败也提交**（哪怕是一个 `FAILED.md` + 日志快照）。

2. **报告与提交没有链接**（0/516 显式指向 headCommit）
   91% 的报告**文本里**提到 sha，但那是给人看的；机器无法据此定位证据。
   最小修复：`report.commit = headCommit`、`report.artifacts = [...]` 两个字段（PROV 导出现在只能靠节点级 git 猜）。

3. **尝试维度没有证据归属**（0/691）
   提交只挂在节点上。一旦重试（当前 0 次，但机制允许），无法回答"第 2 次尝试用了哪个提交、产出了什么"。
   最小修复：`attempts[].headCommit` / `attempts[].reportRef`。

4. **多父血缘此前被漏掉**（148/936，16%）
   导出器只看 `parentId`。已修：遍历 `parentIds`，为每个父生成 `wasDerivedFrom`/`wasInformedBy`/`used(parent report)`。

5. **责任链断在"自动派生"**（737/936 由 lab-lead 创建）
   我们知道"谁创建的"，但不知道**依据什么证据**创建（父报告？某次 run 的 analysis？）。
   PROV 的 `wasInformedBy` 可以补，但我们的 store 里**没有记录 lead 决策与证据的引用**——
   只有 run 的 `startedNodeIds`（179/1819 才有）。这是最贵的缺口：它让"DAG 为什么长这样"不可审计。

6. **性能证据缺席**（0 trace）
   我们做了四个月的 kernel 优化，但没有一个节点附带 profiler trace 或 benchmark 原始文件。
   报告里的 µs 数字**不可复算**。修复：报告 artifacts 字段 + 把 trace/bench 文件纳管（内容寻址）。

### 12.3 一句话总结

我们缺的**不是 PROV 词汇**，而是三类"**可验证的证据链**"：

| 缺口 | 本质 | 代价 |
|---|---|---|
| 失败无产物 | 只有成功才留证据 | 21% 的实验不可回溯 |
| 报告↔提交断链 | 人可读、机不可读 | 无法自动复算、无法审计 |
| 决策无依据引用 | 只记结果不记理由 | DAG 生长不可解释 |

PROV 的价值是把这三类缺口变成**可校验的约束**：
`wasGeneratedBy` 要求每个 activity 至少产出一个 entity（失败必须留证据）；
`used` 要求 activity 引用它实际使用的证据（报告必须绑定提交/父报告）；
`wasInformedBy` + `wasAssociatedWith(plan)` 要求决策有主体、有依据。
