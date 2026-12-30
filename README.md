# DSH MetaInfer Research Lab · 科研实验台

> 在 DSH 中管理实验项目、计算资源、节点工作树和评审记录。

## 按需 GPU 执行模式（`gpuMode: "on_demand"`）

默认情况下，符合条件的单机 DSH 实验项目可使用 **按需 GPU 模式**（`on_demand`），原 **整节点占卡模式**（`node_lifetime`）在新建向导、对话创建与项目设置中仍完整可选：

- **工作原理**：实验节点在思考、读代码、改代码和等待 LLM 推理期间只持有 `0` 张 GPU（其规划需求记录在 `requestedGpu` 中）；需要执行真实 GPU 训练、编译或压测命令时，由 worker 调用 `metainfer_lab({ action: "gpu_job_run", projectId, nodeId, command, gpu, timeoutMinutes, label })` 临时向 Host 申请独占卡。
- **可见性与生命周期**：每次 `gpu_job_run` 会在 DAG 中持久化为一个独立的 `gpu-NNNN`（`kind: "gpu_job"`）结果子节点，挂载在父实验节点下，展示命令、分配卡号、状态、耗时与日志尾部；命令结束并确认进程组退出与租约归还后立即释放 GPU。结果子节点**不会**封存父节点、**不计入** `maxNodes` 实验节点配额、也**不会**再触发额外 LLM 会话；运行中支持直接取消。
- **适用范围与限制**：
  - 支持全部三种执行模式自由切换 **按需占卡**（`on_demand`）或 **整节点占卡**（`node_lifetime`）：
    - **`local` / 单机 `cluster`**：未指定卡时按需借用资源池/协调器空闲卡；配置了指定物理卡/白名单（`devicePolicy`）时，思考阶段在 `DevicePolicy=closed`（0 张卡）的受限 `lab-device-worker` 中运行，调用 `gpu_job_run` 时仅从白名单中借卡并在独立的 `systemd-run --scope` 内核 cgroup 中执行，结束后确认关闭 scope 并立即归还。
    - **`opensandbox`**：思考阶段启动 `0` 卡 OpenSandbox 容器；调用 `gpu_job_run` 时自动采集工作区文件、拉起按需 GPU 临时容器执行命令、将新生成/修改的产物回写至 0 卡容器，并立即销毁 GPU 临时容器、确认释放后归还算力。
  - **不适用于**以下场景（自动回退或须使用 `node_lifetime`）：`workerSandboxMode: "read-only"`、非 DSH 外部执行器（如 Codex）、多父合并节点（`merge`）、多机远程 Fleet 任务（`machines > 1` 或无本地卡的纯远端 Fleet）以及旧版 `runner: "container"`。
  - 显式标记 `cpuOnly: true` 的节点禁止申请或调用 `gpu_job_run`。
  - Host 强制检查命令与脚本中是否硬编码 GPU 可见性变量（如 `CUDA_VISIBLE_DEVICES` / `HIP_VISIBLE_DEVICES` / `ROCR_VISIBLE_DEVICES`）并自动过滤环境变量中的密钥；若进程退出、cgroup scope 关闭或容器/集群释放未获确认，节点与物理卡保持隔离占位直至确认清理。

## 0.13：指定物理计算卡与白名单

新建向导、对话式创建和项目设置提供两项可选输入。填物理编号，用英文或中文逗号分隔。**卡号不是卡数**：只用第 5 号卡时，项目 GPU 配额填 `1`、根节点申请 `1`，指定物理卡填 `5`。只填白名单时按空闲情况选取其中的卡。两项都填时指定卡必须是白名单的子集，每个 GPU 节点必须申请和指定列表等量的卡。CPU 节点不获得卡。未配置策略的项目沿用原来的方式，不存在全局固定的测试卡号。

```json
{
  "config": {
    "executionMode": "local",
    "resourcePools": {"gpu": 1},
    "devicePolicy": {"allowedPhysicalDevices": [5], "physicalDevices": [5]}
  },
  "needs": {"gpu": 1}
}
```

- 只接受 0–1023 的整数，每个列表 1–64 项，禁止重复，非法输入不会自动变为不限制。已有项目要先停止并核销活动、排队和待清理的任务，才能通过人工设置改动或清空限制。没有固定执行模式的旧项目需另建项目才能启用。
- **Local**：直接使用运行 DSH 的机器，在节点的真实工作目录执行。指定卡号后，Linux 通过 `systemd-run --scope` 管理进程及其可访问的设备，不使用 bwrap、容器或私有文件系统。海光 DCU 按 `renderD(128+编号)` 和 PCI 地址核对，NVIDIA 按 Linux 设备编号核对。此模式只适合受信任的代码，不对其他非受管进程承诺全机独占。
- **Cluster**：由协调器分配真实设备。指定物理卡号或白名单只支持单机本地放置，排队和启动复核使用同一列表。远端 Fleet 按每台机器登记的 `localId` 和租约通过 SSH 直连，不猜测跨机器的全局编号。新机器默认直连；已有容器机器须由管理员确认并改选“直连机器（SSH）”，否则明确拒绝启动。
- **OpenSandbox**：旧站点只接受数量。未部署协议升级时前端提示不可用，Host 拒绝带卡号的配置，绝不退回任意卡。本站可选升级见 [站点补丁说明](ops/DEVICE-POLICY.md)。

## 生命周期、故障与维护

启动、重试、自动调度均需 HostAdmission。Host 与沙箱共享尝试代次、截止时间、终态及清理事务：先确认物理清理，再归还原始租约，核对归属并提交，最后释放预算。未确认时保留 `cleanup-pending` 或 `release-pending`；不凭本地进程消失、等待超时或重启强制清空。Fleet 的远端勘验要求机器管理员 SSH、Python 3 和能按设备查询的 `nvidia-smi` 或可识别进程表的海光管理工具，不支持或缺少证据时保留待核验状态。旧版已存在的未决记录不会被强制抹掉。

`metainfer_lab` 的 `health` 返回 `diagnostics`（进程内累计次数、最近 12 项、淘汰和记录失败次数）。同类故障一分钟内限频，最多保留 128 项，不收集命令正文、凭据或异常原文。前端同类降级记录在浏览器控制台，正常取消除外。

客户端在 `client-src` 按功能维护，运行 `npm run build:client` 生成 DSH 所需的单文件入口，`npm run check:client` 检查一致性。后端入口位于 `host/lab-service.js`、`host/runtime.js`、`host/cluster.js` 和 `host/orchestrator.js`，具体逻辑拆在相应的子模块中。

## 新建项目：先选执行模式（0.12）

手动向导和对话创建共用同一个选择。项目建立后模式固定；变更模式请新建项目。历史项目没有 `config.executionMode`，沿用原有的站点与节点配置，不自动迁移。

| 模式 | 适用场景 | 资源与隔离 |
|---|---|---|
| **Local** (`local`) | 本机调试、单机实验 | 使用本项目资源池，不向共享协调器申请 GPU，不提供容器隔离。 |
| **Cluster** (`cluster`) | 多项目共享 GPU、远端 Fleet | GPU 由协调器发放租约。先注册设备或配置 Fleet；CPU 节点只占 Host 配额。调度不等于容器隔离。 |
| **OpenSandbox** (`opensandbox`) | 需要隔离的实验代码 | 使用配置好的审核站点，工作进程与文件在已绑定的容器中执行。当前桥接器限单机、单节点 0–4 张卡、最多 118 分钟，站点总池容量可更大。 |

手动启动、自动调度、重试共用资源请求和准入逻辑。`config.resourcePools.gpu` 是项目总配额，`needs.gpu` 是每个节点的申请**数量**，0 表示不申请 GPU，两者都不是物理卡号。指定后端不可用时不会改投别的后端。Cluster 会使用项目优先级和适用的 Fleet 放置约束；等待中的请求可取消。停止自动运行使本轮的自动排队失效，不会撤销单独提交的手动预约。若遇重启、远端响应不明确或清理无法验证，保留未决归属，不盲目重试。

## 删除项目与本地 Git 清理

默认只删除项目记录与节点数据。勾选确认框中的清理项后，还会尝试移除本项目节点的干净工作树、受管本地分支 `dshex/<projectId>/<nodeId>` 和封存标签 `dshex-sealed/<projectId>/<nodeId>`。**请先备份有用的文件和提交。** 不删除主仓库、基线分支、远端引用或其他项目的引用。存在未提交文件、其他占用、归属无法确认或引用已变化时将跳过并报告。无创建凭据的旧版标签保留，旧分支需要工作树、执行事件和 Git 历史相互印证。

工具调用 `delete_project` 时 `removeWorktrees` 和 `removeGitRefs` 默认均为 `false`。界面勾选会同时发送两项；旧客户端仅发送 `removeWorktrees: true` 不会删除分支或标签。删除结果包括 `worktreesRemoved` 和 `gitRefs.{deleted,kept,warnings}`。

## DSH 内回归验证

在安装了 DSH 的 Linux 主机运行 `bash tests/dsh/check.sh`。脚本通过 DSH headless 和一次性补丁挂载真实插件，使用临时的 DSH 数据目录与独立 Git 仓库，不启动 Web 服务、模型任务或硬件任务，不修改当前 Web 配置。队列与沙箱异常用受控的模拟响应覆盖，不代表已经验证了物理设备或远程服务。

## 一句话

一个 DSH 插件：用 **动态 DAG** 组织科研实验，每个节点 = 一段可编辑的实验指令 + 一个独立 git worktree + 一个 subagent 会话；
**专家组 Agent** 负责审视结果并生长 DAG，**调度 Agent** 负责在有限资源（如 GPU）下决定哪些节点先跑；
用户在 Web GUI 里以 **手动挡（Step）/ 自动挡** 两种节奏推进实验，并把整条迭代路径留在 Git 历史和 DAG 里。

## 核心循环

```
                    ┌──────────────────────────────────────────────┐
                    │ 专家组 Agent（评审/导师）                     │
                    │ 看叶子 + 最近祖先 → 提议新的后继节点（prompt） │
                    └───────────────┬──────────────────────────────┘
                                    │ 创建 planned 节点 / 冻结父节点
                                    ▼
  用户 Step / 自动挡 tick ───►  调度 Agent（资源调度）
                                    │ 在 GPU/并发上限内挑选可启动节点
                                    ▼
                    ┌──────────────────────────────────────────────┐
                    │ 节点执行：git worktree + subagent 单任务会话   │
                    │ 完成 → 自动 commit → 资源释放 → 回到专家组     │
                    └──────────────────────────────────────────────┘
```

## 节点 worktree 文件浏览

节点检查器提供 **「查看 worktree 文件」**。它复用 DSH 官方实现，不自建文件预览器：

- `@deepseek-ai/dsh-client-ui-sidebar-files`：DSH 原生文件树；
- `@deepseek-ai/dsh-client-ui-sidebar-documentpreview`：文本、Markdown、PDF、图片等预览；
- `@deepseek-ai/dsh-client-ui-sidebar-right`：把文件页放进 DSH 原生右侧栏。

点击后 Host 会确保该节点 worktree 存在，再打开该节点会话的文件侧栏。若 worktree 因磁盘回收被删除，Host 会先 `git worktree prune`，再从节点分支重新切出；planned 节点则从记录的基础提交创建分支。预览页头提供文件下载按钮，下载由 Lab Host 校验路径后流式返回，不依赖第三方文件服务。整个过程不会启动实验。

## Local Agent 执行驱动与轨迹

节点可以脱离 DSH 本地 worker，交给官方本地 Agent SDK 执行。当前已接入 Codex：

- SDK：`@openai/codex-sdk`，驱动本地 `codex`（默认包内 CLI，也可用 `codexPath` 指向本机安装）；
- 事件：`thread.started`、`turn.started`、`item.started/updated/completed`、`turn.completed`；
- 轨迹：原始事件逐条写入 `~/.dsh/metainfer-research-lab/executions/<project>/<node>/<attempt>.jsonl`；
- 展示：节点检查器「执行轨迹」实时轮询，结束后保留完整记录；
- 报告：Codex `outputSchema` 直接生成结构化节点报告；
- 恢复：`threadId` 持久化，重试时可恢复同一 Codex thread。

项目配置示例：

```json
{
  "execution": {
    "profiles": {
      "dsh": { "driver": "dsh" },
      "codex": { "driver": "codex" },
      "codex-strong": {
        "driver": "codex",
        "model": "gpt-5-codex",
        "reasoningEffort": "high"
      }
    },
    "taskTypes": {
      "code": "codex-strong"
    }
  }
}
```

专家在 proposal 中可给出 `executionProfile` 或 `taskType`；节点检查器也可为 planned 节点选择 profile。不同 profile 可以指向不同本地 runtime、模型或推理强度。专家自身的模型仍由 `config.models.advisor` / `config.models.scheduler` 等角色配置决定。

Codex 使用本机 Codex 原生登录/配置，不通过 DSH 模型 API。首次使用前需要完成 `codex login`，并确认 `~/.codex` 或 `codexPath` 指向的本地 Codex 可用。

### 直连计算卡与启动预检

Local 和本机 Cluster 指定卡号时使用 DSH 工作进程。机器须支持 systemd 设备访问控制，DSH 需能创建、查询和停止临时进程组；缺少条件时不会换卡或无约束运行。进程组退出得到确认后才归还租约。节点使用主机运行环境，不需要容器镜像；原先明确指定 `runner` 或隔离权限的配置不会被自动降级为直连。

海光卡启动前核对 HIP 枚举的设备数量和 PCI 地址。可在物理卡设置下填写“预检 Python 模块”，例如 `torch, tilelang, deep_gemm`，也可在执行配置中设置：

```json
{
  "executionMode": "local",
  "resourcePools": {"gpu": 1},
  "devicePolicy": {"physicalDevices": [4]},
  "execution": {
    "defaultProfile": "dsh",
    "profiles": {"dsh": {"driver": "dsh", "requiredPythonModules": ["torch", "tilelang"]}}
  }
}
```

这里检查的是节点运行环境的 `python3` 能否导入模块，不安装软件，也不证明版本和性能达标。需要容器隔离时，请另建 OpenSandbox 项目。

### OpenSandbox：区分新任务准入和旧任务清理

管理员可在已配置本地 Bridge 的主机上运行 `node scripts/sandbox-review.mjs admission` 核查新增的历史未知操作；运行 `node scripts/sandbox-review.mjs cleanup prj-xxxxxxxx n-0001` 核查单次任务的释放凭据。两者只输出草案，不写入审核决定。不要把草案直接当作已审核结论。

- 准入：人工逐条核对远端操作和文件摘要，仍须按站点流程批准完整的 `candidate`。若之前审核过的记录发生变化、存在物理拦截标记或站点身份变化，预检继续拒绝。解决阻塞后，对从未执行的 `PREFLIGHT_BLOCKED` 节点手动点“启动”，系统会复查旧归属、归还未使用的预约、重新申请并再次预检，不复用过期租约。
- 清理：先核对尝试、会话、物理设备、容器和后续释放回执。管理员独立批准后，将该节点的 `candidate` 对象单独保存为 `$DSH_HOME/metainfer-research-lab/opensandbox-cleanup/<bindingId>.json`（目录归 DSH 运行用户，权限 `0700`）。恢复扫描只结算证据完全一致的资源，不重放未知命令、不更改实验结果，也不解除外部人工拦截。手动重试时原操作与审核凭据保存在旧尝试中。

## DAG 生长回放

顶部导航条的 **DAG 生长回放** 按项目事件流重建历史 DAG：

- 时间轴覆盖从第一个节点创建到最后一个节点活动；
- 拖动时间轴或播放，展示截至该时间点的节点、状态和父子边；
- 回放只读，不修改节点、项目或运行状态；
- 关闭回放恢复实时视图；
- 数据来自 `/api/metainfer-research-lab/replay`：当前节点、边、完整保留事件和节点时间范围。

## Dashboard

项目主界面顶部导航条有一个 **Dashboard** 按钮；打开后是全屏半透明面板，不改变 DAG 画布的尺寸或位置。

- 支持多个 widget；标题栏鼠标拖动位置，右下角拖动调整大小；
- 调整大小时自动推挤重叠的周边 widget，并对齐到网格和相邻 widget 的边缘/中心；
- 鼠标悬停 widget 标题栏显示齿轮；点击查看该 widget 的运作机理：数据来源、计算/展示规则、生成模式、布局、原始 config/data；
- widget 类型：metric、text、list、activity、chart（多 series 折线图）；
- UI 侧边包含 Dashboard Chat：用自然语言添加、修改、删除 widget；
- Dashboard Chat 由 `lab-dashboard` subagent 处理，返回 reply 和完整 widget 列表，并可同时修改刷新间隔/启停/模式；
- 已存在 widget 的 id 和拖动位置会保留，新 widget 由 Host 分配默认位置；
- 每个 widget 自己拥有数据采集逻辑：
  - `config.collector: "agent"` + `config.query`：为该 widget 单独调用 dashboard subagent；
  - `config.collector: "script"` + `config.script`：为该 widget 单独执行确定性脚本；
  - 后台刷新逐个 widget 独立执行，不使用一份共享逻辑；
- 跨 widget 数据共享暂未实现，后续先做设计；
- 活动日志与 Dashboard 在同一个面板中；
- 布局持久化在 `project.dashboard.widgets[].layout`；聊天记录持久化在 `project.dashboard.chat`；
- 同一项目同时只允许一个 dashboard refresh/chat run；chat 有 120 秒超时和即时 pending UI。

## 文档索引

| 文档 | 内容 | 适合谁 |
|---|---|---|
| [docs/00-system-map.md](docs/00-system-map.md) | **一页纸系统地图**：7 层分层、Agent 在哪几层、三个入口一个门面、四个必踩的坑、核对脚本 | **新会话/新 Agent 先读这个** |
| [docs/01-architecture.md](docs/01-architecture.md) | 目标、不变量、总体架构、数据模型、节点状态机、Git 版本绑定、存储/并发/安全 | 想理解「系统为什么这样设计」 |
| [docs/02-agents-orchestration.md](docs/02-agents-orchestration.md) | 三类 Agent（worker/advisor/scheduler）、提示词、结构化输出、手动/自动挡编排、预算与失败处理 | 想改提示词或编排策略 |
| [docs/03-ui-spec.md](docs/03-ui-spec.md) | 界面信息架构、DAG 画布、节点检查器、对话抽屉、模式开关/Step、空状态、视觉规范 | 想做前端/交互 |
| [docs/04-mvp-plan.md](docs/04-mvp-plan.md) | MVP 范围（做什么/不做什么）、里程碑、验收场景、风险、待拍板问题 | 想排期或验收 |
| [docs/06-multi-tenant-and-model-routing.md](docs/06-multi-tenant-and-model-routing.md) | V3 设计与实现：轻量多实例整卡 GPU 协调器、节点级模型/强度、成本预算；第 9 节为协调器使用/可视化/多协调器治理手册 | 想部署集群或做模型路由 |
| [cluster.example.json](cluster.example.json) | 协调器/client 配置样例（默认关闭） | 部署多机共享 GPU |
| [docs/10-verification-library.md](docs/10-verification-library.md) | 全局验证库（vpt）/验证点模式（chk）与 target 关联的三层模型、存储位置和使用流程 | 想复用历史验证点或改验证库工作台 |

## 设计结论速览（TL;DR）

1. **插件形态**：一个 bundle（Host + Client 两半）。Host 是新服务 `ctx.metainferLab` + `presets.patch.yml` 里声明的
   4 个 Agent preset（worker/advisor/scheduler/controller）+ 一组 `ctx.connection.fetch` 数据路由；Client 在 DSH Web GUI 的
   `sidebar.panellist` 加一个图标，在 `main` 槽注册一个全屏面板 `main#metainfer-research-lab`（两者用同一个 id 关联）。
2. **节点 = git worktree + subagent 会话**：worktree 由插件用 `git worktree add` 管理（**不用** DSH 自带
   `ctx.worktrees`，因为它会移动调用者会话的 cwd 且只支持创建）。DSH 的 sandbox 边界取 `session.header.cwd`，
   而 subagent 子会话的 header.cwd 继承 parent，所以每个节点先建一个 **cwd=worktree 的 node anchor Agent**，
   再在它下面用 `ctx.subagents.startActivation({provider:'spawn', request:{cwd:<worktree>, parent:<node anchor>, prompt, agentPreset:'lab-worker', outputSchema}})` 创建 worker。
3. **完成信号**：`await activation.result`（含 `structured` 与 `stopReason`）；`subagent/end` 事件只有 stopReason，仅作观测。
   继续对话的完成信号是 durable `turn/end`（只认 `reason.kind==='completed'`）。完成后 Host 自动 commit worktree，把报告写入节点记录。
4. **权威状态在 Host**：项目/DAG/节点/运行记录存 `ctx.storageDomain`；Git 仓库保存代码历史；Agent 的输出只是「提案」，
   必须经过 Host 的 schema + 业务规则校验才能变成节点或启动动作。
5. **资源约束是硬校验**：调度 Agent 只是建议，Host 在启动节点前强制检查资源池与并发上限；专家组的输出同样要过校验。
6. **自动挡默认安全**：进程重启后自动挡默认关闭；自动循环有最大步数/最大节点数/最长运行时间/空转熔断。
7. **历史可回看**：DAG 图 + 每个节点的 commit + 封存时的 `dshex/...` git tag + advisor/scheduler 运行记录 + 事件日志，
   四者合起来就是完整的科研迭代路径。
8. **人工确认档不阻塞**：`advisor.acceptMode='confirm'` 时，专家组的新提案先进入 `proposed`（待确认）队列；
   批准才 commit+tag 封存父节点并转 `planned`，拒绝则删除提案。待确认节点不占资源、不参与调度、**不阻塞**任何
   已建立节点的执行；自动挡在只剩待确认提案时进入 `waiting` 状态而不是空转。
9. **确定性超时 + 善后 Agent**：每节点默认 **10 分钟**硬超时（创建节点时可改，上限 4h）。到点由 Host 的
   **Watchdog / Reaper 纯代码**终止：取消 Agent 树 → kill 会话 jobs → 回收 worktree 下 OS 进程 → `nvidia-smi`
   验证 GPU → `finally` 释放资源 → 验证无残留；**全程不经过任何 LLM**。杀完后异步启动 `lab-gc` 善后 Agent 做
   postmortem 与「请求确定性清理」；专家组看到 timeout 失败后自行决定拆小任务 / 延长时间 / 换路 / 放弃分支。

## 命名约定（占位，可改）

| 项 | 取值 |
|---|---|
| bundle 包名 | `dsh-metainfer-research-lab` |
| Host entry id | `metainfer-research-lab` |
| Host 服务 | `ctx.metainferLab` |
| HTTP 前缀 | `/api/metainfer-research-lab` |
| 存储 domain | `metainfer_research_lab`（`$DSH_HOME/storages/` 下；DSH 要求 `/^[a-z][a-z0-9_]*$/`） |
| Git 分支/标签前缀 | `dshex/<projectId>/<nodeId>` |
| UI 标题 | MetaInfer Research Lab · 科研实验台 |

## 使用（快速上手）

1. 浏览器打开/刷新 `http://127.0.0.1:3080`（Host 热加载后，client 需刷新一次页面加载当前版本）。
2. 左侧栏点击 **MetaInfer Research Lab** 图标打开面板。
3. 点「新建项目」，填写本机已有独立目录的绝对路径（如 `/work/demo`、`C:\work\demo`），填写实验说明、根节点指令、时限和资源需求。请核对界面选定的物理卡号与任务指令一致，调度器不会根据提示词改卡。
   - 检查本地路径不会写入。确认创建后，若尚无 Git 仓库，Host 自动初始化（默认 `main`）；没有提交时建立本地基线，空目录也可用。没有 Git 时会提示安装，不会自动安装或推送。
   - 初始提交只纳入不超过 1 MiB 的常见源码、文本和部分项目清单；跳过忽略项、符号链接、嵌套仓库和匹配敏感信息规则的文件。过滤无法识别所有秘密，请使用独立项目目录。已有提交时沿用所选分支；不会代为提交暂存内容，也不会把父仓库当成所选目录。
4. 选中 planned 节点 → **▶ 启动**：Host 创建独立 git worktree、anchor + worker subagent，完成后自动 commit；
   running 卡片有截止倒计时，可取消/查看对话/继续对话。
5. 手动模式点 **▶ Step** 触发一轮 advisor + scheduler；运行记录里可看提案/调度/评审详情。
6. **自动挡**：从停止或暂停状态手动开启时，本次轮次、计时和连续空转/错误次数重新计算。累计轮次、项目节点数、Token 与费用用量不清零。运行中重复点击、等待审批及后台重试不刷新轮次。若暂停原因是「需要你做出决定」或资源未释放，请先处理具体原因；重新开启不会替你解除限制或自动重试失败的节点。
7. **确认档**：设置里 `acceptMode=人工确认` 后，advisor 只生成 proposed 节点（不封存父节点），检查器可编辑/批准/拒绝。
8. **合并**：选中多个 completed 节点 → `⊕ 创建合并节点`；运行中的 merge 节点可在「继续对话」弹窗与 merge agent 交互
   （历史用 DSH 原生轨迹查看），解决冲突后点 **✓ 完成合并**，Host 自动 stage 并提交 merge commit。
9. **节点模型/强度**：项目设置里配置 `modelOptions`（含价格/tags）与角色默认；创建/后继/合并/检查器可选模型与
   reasoning effort；失败节点可「用更强模型重试」，也可在设置里开启 `routing.autoUpgrade` 自动升级（受预算约束，
   每次升级是新 attempt，保留历史）。
10. **多机 GPU 共享（纯 GUI，无需命令行）**：打开任意项目/项目列表页 → **集群设置** →
    勾选启用、角色选 **协调器/两者**，填 `clusterId`、`machineId`、监听地址、token → **保存并应用**；
    其它机器同样进 **集群设置** → 角色 **客户端** → 填同一个 `clusterId`+token 和 coordinator `url` → 保存。
    Host 会热重启 coordinator/client 并持久化配置（无需插件重载/JSON/终端）。GPU 节点自动排队等整卡。
    可视化：DSH 顶栏集群芯片 + 集群弹窗；coordinator 内置看板 `http://<coordinator>:<port>/`（输 token 后 3s 刷新）；
    API `GET /v1/status` 供监控；CLI `scripts/cluster-status.mjs` 仅作运维备用。
    治理：**一个集群只跑一个 coordinator**，其余为 client；已有 clusterId 校验、state 文件锁、machine claim 三道防护。
    **远程 GPU 舰队（V6）**：若控制机没有 GPU，在同一个「集群设置」里展开“远程 GPU 机器（Fleet over SSH）”，
    填 SSH、共享工作目录映射与设备；节点 needs 加 `machines` 即可申请多机整卡，Host 会生成 `.dshex-run/remote.sh|launch.sh`
    让 worker 远程执行（详见下方能力说明）。
    注意：local placement 仍机器亲和；fleet placement（V6）可由 coordinator 跨多台已注册的远程 GPU 机器发多机整卡 lease，
    控制机无需 GPU，worker 通过 SSH 直连远端机器执行。详细说明见 [docs/06 第 9/11/12 节](docs/06-multi-tenant-and-model-routing.md)。
11. **其他**：失败节点 ↻ 重试；项目删除（可选清理 worktree）；`⋯` 菜单推送分支/tag；runs/检查器显示 token/成本；
   确定性超时 kill 后 GC 会异步生成 postmortem。

## 新手指引（动画卡片）

项目列表页 header 的 **“? 新手指引”** 打开近全屏、可滑动的 10 页 SVG 动画卡片：从“节点是一份实验任务”
到 Git worktree、DAG 实验谱系、异步执行、调度队列、集群整卡租约、专家评审与人的决定权，其中第 7 页给出面向技术读者的完整全局架构图，并内嵌 **上一步/下一步** 的 8 步流程演示（根提示词→执行→专家组创建子节点→调度器 ready queue→协调器整卡租约→Git 版本迭代→DAG 生长→merge/push）；第 8 页是可交互的 **模拟 Lab 工作台**（不调用 LLM），可手动启动、查看交互记录、切换自动挡并观察 DAG 生长；最后给出
“目标 → 生长 → 执行 → 评审 → 合并”的心智模型。支持左右按钮、圆点、键盘 ← →、Esc、触摸滑动/鼠标拖拽，
动画使用 CSS keyframes + SVG SMIL 运动粒子。新增项目入口仍在同一 header，以浮窗打开。

## 响应式尺寸（V12）

- Workspace 三列、设置/评审/模型表格、Modal、Drawer、Copilot 大抽屉、Topbar 与活动日志均增加了
  clamp/minmax/媒体断点（1180 / 980 / 760 / 640 / 420px），窄屏会隐藏 NodeRail、改为上下布局、
  表格折叠为 2/1 列。
- DAG 节点坐标是逻辑画布坐标，画布已有 fit/zoom；不会随窗口尺寸重排节点坐标（否则连线和缩放会错位）。
- 返回 Lab 按钮已移到顶部安全位置；Copilot 大抽屉自适应视口并保留原生打开 fallback。

## Copilot 原生对话嵌入实验（V12）

项目 Copilot 已改为尝试**嵌入 DSH 原生 Conversation**：持久 `lab-chat` session、原生 Chat/Trajectory/实时思考/
composer，装入一个近全屏滑出大抽屉（不是窄侧栏）。右侧/顶栏打开后通过 `SessionProvider` +
`renderFactorySlot('conversation.content')` 渲染原生会话；close/Esc 关闭并释放 session reference。
若该 Slot 嵌入在当前 DSH 版本不可用，抽屉会显示 fallback：**在 DSH 原生窗口打开 / 打开轨迹 / 重试**，
header 也始终保留原生打开按钮。复用同一 project.copilotSessionId，历史保留；Copilot 默认只读并带项目上下文工具。

## 专家组实时可见与项目 Copilot（V11）

- 项目顶栏新增 **“专家组”chip**：实时显示后台 advisor / reviewer / scheduler / GC 的 running 数量与角色组成；
  点开 Runs 可看 live 状态、耗时、模型，并可直接 **在 DSH 中打开轨迹或对话**（原生 Trajectory/Chat，
  running 时也是实时的），无需等专家 run 结束。
- 项目主页面右侧新增可收缩的 **项目 Copilot** 侧边栏：可以直接讨论整个项目的 DAG 进度、节点报告、
  失败原因、runs 与下一步；Copilot 每轮拿到完整项目状态快照，并可调用 `metainfer_lab` 读取实时状态。
  顶栏开关/面板关闭/Esc 均可收起，展开状态按项目记忆；默认只读，不会自行启动或取消实验。
- 自动挡停止或 Host 重载时，会取消/标记遗留的专家 run，避免出现永远“运行中”的假象。

## UI 导航与配置体验（V10）

- 打开节点的 DSH 原生对话/轨迹后，右下角出现 **← 返回 Lab 项目**；点击或手动点侧栏 Lab 图标都会回到
  刚才的同一个项目/节点，不再退回任务列表。
- 项目设置「提示词覆盖」现在直接显示 Host 默认提示词（未覆盖时），并标记「使用默认值 / 已覆盖」；
  每项可「恢复默认」，保存时不会把默认文本误存成覆盖。worker 前缀默认无额外前缀，Host 会在自定义
  基础提示词后追加规则/schema/快照。
- 有枚举配置的字段都改为下拉：模型 provider/model（节点模型、项目角色模型、reviewers、modelOptions）、
  推理强度、放置模式/远端执行方式 等；资源需求 key 从项目资源池下拉。自由文本（lens、id、tags、价格、
  仓库路径、任务 prompt）保持输入。

## Windows 兼容性

Host 插件只用 Node 内置模块 + zod，主流程可运行在 Windows 上的 DSH：

- **Agent presets**：worker/merge 在 Windows 自动启用 `tool-pwsh` 并禁用 `tool-bash`（presets 中已有
  `!!js process.platform === 'win32'` 条件）；prompt 本身不含 POSIX 专用命令。
- **路径**：项目/worktree/配置路径统一走 `node:path`；Git worktree 列表路径比较已做分隔符归一化
  （Windows Git 输出正斜杠、Node 为反斜杠）；`.dshex-run/`、storage 路径同样兼容。
- **超时回收**：Linux 使用 `/proc/<pid>/cwd` 扫描并 SIGTERM/SIGKILL；Windows 没有 `/proc`，由 DSH 的
  session jobs（Windows job objects）负责主要进程树终止，termination 记录会带
  `reaper: "unsupported"` / `reaperSupported: false` 和说明；GPU 验证仍执行。macOS 同理为 best-effort。
- **远程 Fleet**：每个节点生成 `.dshex-run/remote.sh|launch.sh`（POSIX）、`remote.ps1|launch.ps1` 和
  `remote.cmd|launch.cmd`（Windows），以及跨平台 `runner.mjs`；worker 提示词按 Host 平台给出命令。
  Windows 本机 worktree 路径（如 `C:\...`）必须通过 **Fleet pathMap** 映射到远端 Linux 机器上的
  POSIX/NFS 路径，否则 start 会明确报 `fleet_path_map_required`。
- **自测**：临时文件使用 `os.tmpdir()`，不再硬编码 `/tmp`；demo 仓库路径可用
  `MIRL_DEMO_REPO` 环境变量或同级 `../metainfer-demo-repo`。
- **已知边界**：Windows 上未经真实 GPU/SSH E2E 验证（开发机为 Linux）；remote fleet 的执行机器
  仍假定 Linux + bash；Windows 本地进程残留检测弱于 Linux，建议上线前在目标 Windows 机器跑一遍
  `node --check host/*.js client.js`、`node scripts/selftest.mjs` 和一个本地 demo 项目。

## 多机多节点能力（V6 远程 GPU 舰队）

适用场景：DSH Lab 跑在无 GPU 的控制机，GPU 在若干台服务器上；所有机器挂 NFS，
控制机通过 SSH 直连 GPU 机器执行训练。V6 已支持：

- 集群设置里配置 **Fleet（SSH + NFS）**：机器、SSH、直连方式（`container.runtime: "none"`）、设备、pathMap；
- 节点声明 `needs: {gpu: 4, machines: 2}`：Host **先**向 coordinator 申请跨机整卡 lease（不足则整个请求排队），
  **再**在 worktree 生成 `.dshex-run/remote.sh` / `.dshex-run/launch.sh`（注入 rank/world size/GPU/master 环境），
  worker 通过包装器 SSH 到租到的机器执行 GPU 程序；
- worktree 在 NFS 上，各台机器能看到同一份代码；`.dshex-run/` 已被 git exclude，不会进入实验 commit；
- 支持单机多卡、单机多节点、单节点跨多机（torchrun/MPI 风格启动）。

仍有限制：worker agent 本身仍在控制机（只有 GPU 命令远程执行）；SSH 和机器原生运行环境需预先配置；远端进程不会因 lease
到期被自动 kill；项目 DAG 仍为单 DSH 本地存储（无跨 DSH 项目联邦）；不支持 K8s/Slurm 编排。
详见 [docs/06 第 11 节](docs/06-multi-tenant-and-model-routing.md)。

## 节点会话历史复用 DSH 原生轨迹（V8）

点开节点对话历史不再使用 Lab 自带的简单 transcript，而是通过 DSH 的 `uiWorkspace.openSession` 直接打开该
agent 的原生 Conversation，并预设 **Trajectory** 标签：turn/step 分界、时间轴概览、长历史分页/搜索/折叠、
工具调用分类与调用详情 inspector 等均由 DSH 原生提供。节点检查器还列出每次 attempt 的 Session，可分别打开。
原生轨迹标签需在 DSH 设置 → 通用 → 显示代码工作视图 开启（否则原生回退到 Chat，Lab 会提示）。
继续对话仍走 Lab 的“继续对话”弹窗（`node.message`），以保留密封/资源/lease 等实验语义。详见
[docs/06 第 13 节](docs/06-multi-tenant-and-model-routing.md)。

## GPU 节点分配诉求（自然语言，V7）

项目设置新增 **“GPU 节点分配诉求（自然语言）”**：例如“必须使用 A100；尽量同一机架；NVLink 互联；不要 H100”。
Host 会把它编译成结构化约束（硬性 require / 软性 prefer / 排除 / 同机架），coordinator 在 fleet 分配时执行：
硬约束不满足就整个请求排队，软偏好按顺序优先匹配。可在 GUI 里“解析预览”查看 summary/逐条解释/warnings，
再保存。Fleet 机器配置增加 labels（如 gpu=a100、rack=rack-a、interconnect=nvlink）供策略匹配；
节点 lease 面板显示机器 labels。详见 [docs/06 第 12 节](docs/06-multi-tenant-and-model-routing.md)。

## 集群模式下 "项目内 scheduler" 与 "协调器" 的分工

- **项目内 scheduler（设置里的 scheduler 提示词）**：每个项目/DSH 实例内的 LLM 调度员，只决定
  "本项目哪些 planned 节点先启动"；它**不能预占 GPU**，也不能选机器。它的快照里会包含
  `cluster` 段（全局空闲卡、本项目 leases/排队、项目 GPU 配额、machineId），提示词会自动附加
  "协调器才是 GPU 准入权威" 的说明。
- **集群协调器（coordinator）**：确定性服务，集群级整卡 lease 的唯一权威；负责发放/排队/续约/TTL/用量。
  GPU 节点能否真正启动，取决于 coordinator 是否发卡；scheduler 的建议只是请求。
- 项目之间争同一张卡时，按 `clusterPriority`（0–100，项目设置可调）+ 队列 FIFO 决定顺序；
  项目自身的 `resourcePools.gpu` 是**项目并发配额**，超出会被 Host 以 `project_gpu_quota` 拒绝。
- 集群模式下 GPU 节点不支持原地 follow-up（会没有租约）；「继续」请用 retry/escalate 开新 attempt，
  会自动重新 acquire 整卡。详细机制见 [docs/06 第 10 节](docs/06-multi-tenant-and-model-routing.md)。

> 提示：worker/merge 在沙箱内运行，`.git` 目录对它们只读；所有 git 写操作（commit/merge/push）都由 Host 执行。
> 若插件更新了 Host 代码，可用 `plugin_manager set_bundle` 关闭再启用实现热加载；client 更新刷新页面即可。

## 状态

- 设计基线：本机安装的 DSH `0.2.1-rc.2`（`$DSH_INSTALL/`）
- [x] Host / Client 扩展点可行性调研（基于本机安装的 DSH 源码与类型）
- [x] 架构、数据模型、状态机、Git 策略、Agent 角色、UI 方案设计（docs/01–04）
- [x] 关键 API 源码级复核：preset 挂载、`dsh.bundle.patch` 数组、storage domain 命名、Connection fetch 路由、
      sandbox 边界、`sessionQuery`、`maxActiveSubagents`、`worktrees` 的 cwd 副作用
- [x] 独立评审 Agent 复核并修订（sandbox 边界改为 per-node anchor、删除错误的 `maxDepth:0`、
      修正 per-record key 规则、修正 outputSchema 子集、补充 controller/anchor 会话持久化、自动挡防自激等）
- [x] 关键决策已确认（2026-10-23）：命名 `dsh-metainfer-research-lab`、MVP 单父 + v2 git merge 融合、
      v2 异构模型对抗评审、confirm 人工确认档（不阻塞）、worker 可联网、新建 demo 仓库（`../metainfer-demo-repo/`）
- [x] 超时/GC 决策已确认（2026-10-23）：默认 10min 硬超时、创建节点可选执行时间、Host 脚本确定性 kill
      （cancel/dispose → jobs → /proc 进程 → GPU 验证 → finally 释放）、GC 善后 Agent 只做 postmortem/清理请求、
      专家组看到 timeout 后自行决定后续
- [ ] 用户确认剩余细节（见 04 §7 末尾，不阻塞开工）
- [x] **M0 已完成并安装**：可安装骨架、Host storage/HTTP、Client 面板/图标/locale；安装结果 `application: applied`，
      Host 插件与 5 个 preset 行 active，Client 侧栏图标与 `main` 面板槽位 active。验证记录见
      [docs/05-verification.md](docs/05-verification.md)
- [x] **M1 Host/Client 已实现并热加载**：GitEngine（仓库校验）、ProjectStore（projects/nodes/events + revision）、
      项目创建/根节点、`/state` `/events` `/commands`、项目向导 + 分层 DAG 画布 + 检查器 + 活动日志 + 轮询；
      离线自测 17/17 通过。验证记录见 [docs/05-verification.md](docs/05-verification.md)
- [x] **M2 已实现并 E2E 验证**：per-node worktree + anchor + worker activation、自动 commit、失败/取消/继续对话、
      transcript 抽屉、确定性超时 watchdog + Reaper（真实 demo 仓库跑通；超时 kill verifiedClean）、`metainfer_lab` agent 工具。
      记录见 [docs/05-verification.md](docs/05-verification.md)
- [x] **M3 已实现并 E2E 验证**：advisor/scheduler + 手动 Step + 后继节点/封存 + runs/cycles + 运行详情；
      confirm 模式 proposed/批准/拒绝已跑通。记录见 [docs/05-verification.md](docs/05-verification.md)
- [x] **M4 已实现并 E2E 验证**：自动挡（budget/暂停原因/waitingConfirmation）、confirm 审批、重启 reconcile、
      GC 善后 Agent（超时→异步 postmortem）。记录见同上
- [x] **V1 已实现并验证**：项目删除（可选 worktree 清理）、失败节点重试、19/19 离线自测、
      E2E 删除 5 个测试项目并清理 worktree
- [x] **V2 已实现并 E2E 验证**：多父 merge 节点 + 人在环路 merge Agent（冲突解析、Host 自动 stage 后提交 merge commit）、
      异构模型评审 panel（双 lens 并行）、token 用量/预算（auto.maxTokens → paused）、远程 push、GC 善后、交互式运行详情
- [x] **V3 已实现并 E2E 验证**：
      **节点级模型/推理强度**（`modelOptions`/`models`/`routing` + `GET /models` + attempts 时间线 + 每 attempt 成本 +
      手动 `node.escalate`/`node.retry {model|upgrade}` + 自动升级开关，受 `auto.maxCostUsd` 约束）；
      **轻量多实例整卡 GPU 协调器**（任意 DSH 实例可作为 coordinator，HTTP+JSON+Bearer，机器/实例心跳、
      lease/队列/续约/TTL 回收、GPU-秒 usage；GPU 节点先租后跑、排队 `resourceWait`、auto `awaitingGpu`）。
      配置示例见 [cluster.example.json](cluster.example.json)；详细设计与验证见
      [docs/06-multi-tenant-and-model-routing.md](docs/06-multi-tenant-and-model-routing.md)、
      [docs/05-verification.md](docs/05-verification.md)
- [ ] 用户浏览器端到端确认（刷新 → M1–V3 全部 UI 路径；记录见 docs/05-verification.md 末章）
