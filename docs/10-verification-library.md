# 10 · 全局验证库（vpt）与目标关联

## 为什么不是 target 的 `checkpoints`

早期原型把“验证点挖掘”放在某个形式化验证 target 的工作台里，挖掘结果写入
`formal` 记录的 `checkpoints` 数组。这样得到的点虽然能在该 target 内审阅，却不能跨
target、跨项目复用，实际上没有“验证库”。

现在把数据分成三层：

| 层 | 例子 / 前缀 | 归属 | 用途 |
|---|---|---|---|
| 高位问题模式 | `chk-sync`、`chk-fp-tolerance`、…（`host/formal-patterns.js`） | 全局种子模板 | 提醒应在哪些构造上提问；目前是静态种子知识 |
| 验证点库条目 | `vpt-xxxxxxxx` | **全局跨项目验证库** | 可复用的具体验证点：证据、检查义务、适用范围、来源、引用、版本；草稿/发布/弃用 |
| target 关联 | `tvl-xxxxxxxx`（旧 `ckp-*` 迁移后保留 id） | 某个 target/commit | 引用 `vpt@revision`，保存本 target 的审阅状态和本地证据 |

验证点正文以全局库为准。target 上的 link 是对某个 revision 的固定引用，附带一份
用于展示/审计的 snapshot；库条目更新后 link 会显示 `stale`，需要人工刷新关联。
人工接受/忽略的是 **link**，不等于把点发布进库；发布/弃用是库层面的人工动作。

## 存储

- 全局库：`$DSH_HOME/storages/metainfer_research_lab_library/library.json`
  - 所有 `vpt-*`、每个项目的库工作台聊天记录；
  - 同级 `library-events.jsonl` 记录创建/修改/审阅事件（best effort 追加日志）。
- target 记录：原来每个项目的 `formal` 表里只保存 `checkpoints` 链接和 target
  model/spec/审批状态；不再保存“库”的权威正文。
- 旧 `ckp-*` 迁移：首次打开 target、首次打开验证库或首次发起库聊天时，系统扫描所有
  target 中没有 `pointId` 的旧 checkpoint，按标题去重并写入 `vpt-*`，再把旧记录补上
  `pointId/pointRevision`，保留原 id 和审阅状态。

## 两个工作台

### 形式化验证工作台（target 级）

- “验证点”页只做 **从验证库检索 / 关联 / 刷新 / 接受/忽略**，以及查看本 target 的
  link；不再把验证点挖掘按钮放在这里。
- 被接受的 link 会进入 AI 起草 model/spec 时的 “Accepted checkpoints”，当前版本中
  AI 起草提示词会显式列出这些义务。
- 库条目变化后，link 显示“库条目已更新 / 更新关联”。

### 验证库工作台（库级，项目菜单）

- 不是某个 target 的附属：打开窗口不需要 target；可选“来源 target”作为本轮对话的
  上下文与证据来源，只用于 source/provenance；
- 每个项目一个独立的 continuable library agent session（preset `lab-library`，
  tool `lab_library`），聊天记录保存在全局库的 `chats[projectId]`；
- AI 可以检索库/模式、读取来源 target、提交 `vpt-*` 草稿、修改草稿；
- AI **不能**发布、弃用、关联或批准；右栏只有人类可以发布/弃用/转回草稿；
- 项目菜单里的 `验证库工作台` 是新的入口，旧的 target 绑定挖掘界面已移除。

## 使用流程

1. 在验证库工作台（可指定来源 target）通过聊天检索和挖掘，生成 `vpt` 草稿；
2. 在右栏人工审阅并发布 `vpt`；
3. 打开目标形式化验证工作台 → “验证点”页 → 检索全局库 → 关联到本 target；
4. 在本 target 上接受/忽略 link；AI 起草时只使用已接受的 link；
5. 验证有结论后回到验证库更新点（或创建新 revision）；已经链接的 target 会看到
   stale 提示，由人决定是否刷新。

## API / 工具

- HTTP（需要 operator 认证）：
  - `library.list` / `library.get` / `library.review`
  - `library.chat.get` / `library.chat.send`
  - `formal.link`（包含 `refresh: true`） / `formal.checkpoint.review`
- 读/写库的 Agent 工具：`lab_library`（preset `lab-library`）。
- target 的 `lab_formal` 现在只做读取 target、提交 model/spec、列出本 target 的 link；
  验证点挖掘完全由 `lab_library` 在验证库工作台完成。

## 当前边界

- `chk-*` 高位模式仍是代码里的静态种子（全局但尚未支持人工编辑/发布）；如需让高层
  问题库本身持续积累，下一步应把它迁入全局库并增加 pattern 的审阅 API/UI。
- 仍没有 web 检索；模式引用来自种子知识。
- 本阶段不做机器证明/证明检查：`vpt` 是待验证的问题/义务，不是已证明结论。
