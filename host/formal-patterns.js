/**
 * Seed library of high-level formal-verification checkpoints.
 *
 * This is the shared "what tends to go wrong" knowledge base. Patterns are
 * deliberately phrased as questions/obligations with applicability and non-
 * applicability conditions, not as claims that a bug exists. Agents retrieve
 * them, combine them with the target's source/disassembly, and propose
 * project-specific checkpoint instances for human triage.
 *
 * P1 keeps the first curated seed in code so every project sees the same
 * version; a later release can move these entries into the versioned formal
 * library window without changing the ids.
 */
export const FORMAL_PATTERNS = Object.freeze([
  {
    id: 'chk-sync',
    title: '异步拷贝、TMA、tcgen05 与计算之间缺少 wait/fence/mbarrier',
    category: 'concurrency',
    kind: 'risk',
    summary: '异步生产者与消费者之间的可见性/完成关系没有被证明，消费者可能读到未完成的数据。',
    checkQuestion: '每条异步写（cp.async/TMA/tcgen05/mbarrier 等）在消费者读取前是否由正确的 wait/fence/mbarrier 建立 happens-before，并覆盖所有线程角色和路径？',
    appliesWhen: '代码含异步拷贝、TMA、tcgen05、mbarrier、异步代理、warp specialization 或手工流水线。',
    notAppliesWhen: '纯同步加载/计算，或所有数据依赖都由同一线程顺序完成。',
    suggestedObligation: '建立异步事件图与 happens-before 关系，证明生产完成先于消费，并覆盖所有调度。',
    keywords: ['async copy', 'cp.async', 'TMA', 'tcgen05', 'mbarrier', 'wait', 'fence', '异步', '流水线'],
    severityHint: 'high',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
    ],
  },
  {
    id: 'chk-race',
    title: '共享内存/全局内存数据竞争、barrier 不一致或 warp 特化死锁',
    category: 'concurrency',
    kind: 'risk',
    summary: '不同线程/角色并发读写同一位置且无同步；或 barrier 参与者不一致导致死锁/非终止。',
    checkQuestion: '是否存在写-写/读-写竞争、barrier 在不同分支上的参与者不一致、或某些 warp 永远不会到达同步点？',
    appliesWhen: '代码含共享内存、命名/集群 barrier、warp 特化、异步任务或循环内的同步。',
    notAppliesWhen: '单线程/单角色、所有访存互不相交且无同步需求。',
    suggestedObligation: '证明数据竞争自由、barrier 参与者一致，并证明所有线程在有限步内到达汇合点。',
    keywords: ['race', 'data race', 'barrier', 'deadlock', 'warp specialization', '数据竞争', '死锁', '同步'],
    severityHint: 'high',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
    ],
  },
  {
    id: 'chk-memory-model',
    title: '弱内存模型/提交范围/代理顺序假设未声明显式',
    category: 'concurrency',
    kind: 'assumption',
    summary: '分析依赖了未声明的内存模型、传递性、CLC、代理 fence 或硬件可见性假设。',
    checkQuestion: '本次分析依赖哪些内存模型假设？每个假设是论文/模型明确支持的，还是被静默接受了？不满足时结论是否降级为 unknown？',
    appliesWhen: '使用 PTX/CUDA/AMD 内存模型、fence/acquire/release、代理访问、shared/global 交互或弱排序。',
    notAppliesWhen: '顺序一致、单线程或与内存顺序无关的纯算术代码。',
    suggestedObligation: '把内存模型/传递性/可见性假设登记为显式 assumption，并说明其适用范围与失效后果。',
    keywords: ['memory model', 'happens-before', 'fence', 'acquire', 'release', 'visibility', 'PTX', '内存模型', '可见性'],
    severityHint: 'high',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
    ],
  },
  {
    id: 'chk-bounds',
    title: '索引/偏移/指针 32 位溢出或越界访问',
    category: 'memory',
    kind: 'risk',
    summary: '大形状、步长、页表或二维 tile 的地址运算在边界处溢出或越过分配范围。',
    checkQuestion: '对所有合法输入（含极大形状），索引/偏移在计算与使用前是否都落在已分配的地址范围内，且没有 32 位截断溢出？',
    appliesWhen: '存在索引/偏移算术、stride、页表、tile 边界、大形状、32 位整数或指针转换。',
    notAppliesWhen: '范围极小且已有证明/断言保证，且所有索引类型有足够位宽。',
    suggestedObligation: '证明索引上界 ≤ 分配范围，并在每个整数截断/转换前证明不溢出；覆盖空/零/奇异形状。',
    keywords: ['bounds', 'overflow', 'index', 'offset', 'OOB', 'stride', '越界', '溢出', '索引'],
    severityHint: 'high',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
    ],
  },
  {
    id: 'chk-alignment',
    title: '向量化/TMA/MMA 描述符的对齐与约束未证明',
    category: 'memory',
    kind: 'property',
    summary: '访问地址、共享内存布局或 tensor core 描述符不满足硬件/指令要求的对齐与范围。',
    checkQuestion: '每条向量化访问、ldmatrix、TMA、MMA/tcgen05 描述符的地址、长度、步长与对齐约束是否都满足要求？',
    appliesWhen: '代码含向量化访存、ldmatrix、TMA、tensor core 描述符、shared memory 对齐、swizzle 或 packed 类型。',
    notAppliesWhen: '逐元素标量访问且无对齐/描述符约束。',
    suggestedObligation: '把对齐/范围/布局约束写成前置条件，并对参数化形状证明其成立。',
    keywords: ['alignment', 'ldmatrix', 'MMA', 'TMA', 'descriptor', 'vectorized', '对齐', '向量化'],
    severityHint: 'medium',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'VeriTile', url: 'https://arxiv.org/abs/2612.23724' },
    ],
  },
  {
    id: 'chk-layout',
    title: 'tile/swizzle/layout 映射与数学索引不一致',
    category: 'layout',
    kind: 'risk',
    summary: '显式 layout、swizzle、转置、padding 或 shared-memory bank 映射写错，计算仍可能数值正确但只对特定形状成立。',
    checkQuestion: '形式化规范中的逻辑索引到物理地址/线程映射是否与代码一致（tile、swizzle、转置、padding、bank 映射），是否覆盖所有形状？',
    appliesWhen: '代码显式管理 tile/swizzle/layout、shared memory、padding、bank 冲突规避或自定义 index mapping。',
    notAppliesWhen: '由编译器全权处理布局且验证对象是编译器后的 PTX，或布局固定且已证明。',
    suggestedObligation: '定义逻辑索引到物理索引的映射，证明与实现一致，并验证读写配对与形状边界。',
    keywords: ['layout', 'swizzle', 'tile', 'stride', 'bank conflict', 'transpose', '布局', '分块', '映射'],
    severityHint: 'medium',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
    ],
  },
  {
    id: 'chk-fp-tolerance',
    title: '浮点近似/舍入误差未被规范或容差显式覆盖',
    category: 'numerical',
    kind: 'property',
    summary: '数学规范与低精度实现之间的误差界未被声明，或分析使用了精确实数等价但代码是近似实现。',
    checkQuestion: '规范是否定义了误差度量与容差？近似 exp/tanh/激活、快速数学、低精度类型与累加顺序是否有显式假设和误差界？',
    appliesWhen: '代码含近似数学、低精度（bf16/fp16/fp8）、快速数学、重排累加、容差或相对/绝对误差。',
    notAppliesWhen: '精确整数/布尔计算，或规范明确要求精确等价且实现确实是精确的。',
    suggestedObligation: '在声明假设（舍入模式、FTZ/NaN/Inf、累加顺序）下证明或实测误差 ≤ ε；把重写规则列为 assumption 或单独证明。',
    keywords: ['floating point', 'fp', 'tolerance', 'rounding', 'approx', 'bf16', 'fp8', '浮点', '容差', '舍入', '近似'],
    severityHint: 'high',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'VeriTile', url: 'https://arxiv.org/abs/2612.23724' },
      { title: 'Verified but Vacuous', url: 'https://arxiv.org/abs/2611.05590' },
    ],
  },
  {
    id: 'chk-fp-special',
    title: 'NaN/Inf/denormal/零/符号等特殊值未被覆盖',
    category: 'numerical',
    kind: 'coverage',
    summary: '规范只覆盖通常有限输入，实现/硬件对特殊值或边界值的语义不同。',
    checkQuestion: '域边界、NaN/Inf、denormal、±0、负零、符号翻转、溢出和减法吸收等情况是明确排除、定义还是需要证明？',
    appliesWhen: '浮点计算、激活函数、归一化、exp/log、cast、近似数学或使用快速数学开关。',
    notAppliesWhen: '输入域显式只含有限正常数且前置条件已检查。',
    suggestedObligation: '把特殊值处理写成规范前置条件或行为分支，逐一证明/测试并登记未覆盖情况。',
    keywords: ['NaN', 'Inf', 'denormal', 'special values', 'signed zero', '特殊值', '非数', '无穷'],
    severityHint: 'medium',
    references: [
      { title: 'VeriTile', url: 'https://arxiv.org/abs/2612.23724' },
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
    ],
  },
  {
    id: 'chk-casts',
    title: 'dtype 转换、缩放、截断与累加精度语义缺失',
    category: 'numerical',
    kind: 'coverage',
    summary: 'bf16/fp16/fp8/int 转换、累加器宽度、缩放/量化或截断语义没有进入模型/规范。',
    checkQuestion: '每次类型转换的舍入/饱和/截断语义、累加器精度、缩放因子与量化边界是否在模型中定义？',
    appliesWhen: '代码含 dtype 转换、low-precision GEMM/accumulator、量化、packed int、缩放常数或 cast。',
    notAppliesWhen: '单一 IEEE 类型且无转换/缩放，或转换语义已由显式模型给出。',
    suggestedObligation: '定义每个 cast 与累加器的语义和误差贡献，并证明端到端精度界。',
    keywords: ['cast', 'dtype', 'bf16', 'fp16', 'fp8', 'accumulator', 'quantization', 'truncate', '类型', '截断', '量化'],
    severityHint: 'medium',
    references: [
      { title: 'VeriTile', url: 'https://arxiv.org/abs/2612.23724' },
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
    ],
  },
  {
    id: 'chk-bits',
    title: '位级变换/近似使提升规则失效或引入错误数学语义',
    category: 'numerical',
    kind: 'risk',
    summary: '实现用位操作、整数算术或魔数实现数学函数；若形式化模型只看到高级算子，会错判等价。',
    checkQuestion: '被验证的代码是否含 bitcast、位运算、魔数近似、查找表或手工数学实现？模型/提升规则是否逐条覆盖这些操作？',
    appliesWhen: '代码含位运算、float 位级处理、近似激活/指数、整数化数学、直接 PTX 指令。',
    notAppliesWhen: '只用可形式化定义的高级算子且没有位级优化。',
    suggestedObligation: '对每个 lifting/bitwise 规则给出适用条件与误差界，无法识别时输出 unknown 而非假设等价。',
    keywords: ['bitwise', 'bit manipulation', 'lifting', 'approximation', 'magic number', '位操作', '提升', '近似'],
    severityHint: 'medium',
    references: [
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
    ],
  },
  {
    id: 'chk-dynamic-shape',
    title: '动态形状、空/奇异尺寸与 tail/mask 未覆盖',
    category: 'coverage',
    kind: 'coverage',
    summary: '只验证了常见形状（整除、非空、均匀），对 0/1/奇数/尾块/非对齐/极大形状未定义或未证明。',
    checkQuestion: '当尺寸为 0、1、奇数、不能整除 tile、未按向量宽度对齐，或超出符号范围时，路径、掩码与边界是否正确？',
    appliesWhen: '代码含动态 shape、tail loop、mask/predication、split-K、分页/变长、tile 边界。',
    notAppliesWhen: '前置条件显式限制为固定的对齐形状且已检查。',
    suggestedObligation: '枚举并证明边界形状与 tail/mask 路径；把未覆盖域写进前置条件或标注 coverage gap。',
    keywords: ['dynamic shape', 'tail', 'mask', 'edge', 'zero', 'odd', '边界', '动态形状', '掩码', '尾块'],
    severityHint: 'medium',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'VeriTile', url: 'https://arxiv.org/abs/2612.23724' },
    ],
  },
  {
    id: 'chk-termination',
    title: 'tile/动态循环不变量、进度与终止性未证明',
    category: 'loop',
    kind: 'property',
    summary: '符号边界的循环、动态调度或异步等待可能不终止、不保持不变量，或导致 SMT 超时。',
    checkQuestion: '循环不变量在初始化、保持和退出时是否都成立？有符号/数据相关边界时如何证明终止？等待/barrier 是否保证所有参与者最终到达？',
    appliesWhen: '循环边界依赖符号输入、tile 循环、数据相关任务、异步等待或动态调度。',
    notAppliesWhen: '有常量上界且无等待的简单循环，或已单独证明终止。',
    suggestedObligation: '给出循环不变量、进度度量和终止证明；辅助 assertion 也要作为独立义务检查。',
    keywords: ['termination', 'loop invariant', 'progress', 'symbolic bound', 'deadlock', '终止', '循环不变量', '进度'],
    severityHint: 'high',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
    ],
  },
  {
    id: 'chk-precondition',
    title: 'host/launch 配置与前置条件未进入规范或未检查',
    category: 'host',
    kind: 'assumption',
    summary: '形状、dtype、指针、stride、对齐、grid/block、架构等启动条件被隐含假设，越界/契约外输入没有定义。',
    checkQuestion: '规范是否声明 host/launch 前置条件（requires）？调用方是否满足？越界/错误配置的行为是排除、报错还是需要证明？',
    appliesWhen: 'kernel launch 有参数、形状、dtype、指针、对齐/架构约束、grid/block 配置或 host 调度。',
    notAppliesWhen: '无输入参数的纯函数，或所有前置条件已在调用点强制检查。',
    suggestedObligation: '把 host/launch 前置条件写成显式 requires，证明主机侧满足或在非法输入时安全失败。',
    keywords: ['host', 'launch', 'requires', 'precondition', 'configuration', 'grid', 'block', 'shape', '前置条件', '启动配置'],
    severityHint: 'medium',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'Verified but Vacuous', url: 'https://arxiv.org/abs/2611.05590' },
    ],
  },
  {
    id: 'chk-spec-fidelity',
    title: '形式化规范不忠实、过强/过弱、空泛或自指',
    category: 'spec',
    kind: 'fidelity',
    summary: '类型检查/证明通过只能说明证明逻辑成立，不能说明 spec 捕获了非形式需求；spec 可能空泛、过强、自指或被改写。',
    checkQuestion: '非形式需求与形式化定义/定理陈述一一对应吗？前提可满足吗？规范是否过弱/过强、空泛、包含自指或绑定到错误的谓词？',
    appliesWhen: '任何 AI 生成或人类修改的 model/spec 修订；定义多、声明复杂或经历多轮迭代时优先。',
    notAppliesWhen: '仅修改证明体、陈述位置/定义所影响节点未变且已做过语义审阅。',
    suggestedObligation: '人类审阅接口与定义（可用 type-dependency 审查锥）；检查空泛性、前提可满足性、spec 绑定与独立性。',
    keywords: ['spec', 'fidelity', 'vacuity', 'self-reference', 'binding', 'semantic hallucination', '规范', '忠实性', '空泛', '自指'],
    severityHint: 'high',
    references: [
      { title: 'Lean Atlas', url: 'https://arxiv.org/abs/2604.16347' },
      { title: 'Numina Fuse', url: 'https://arxiv.org/abs/2610.33860' },
      { title: 'Verified but Vacuous', url: 'https://arxiv.org/abs/2611.05590' },
      { title: 'VeriTile trust audit', url: 'https://veriinfra-lab.github.io/VeriTile/proofs/trust-audit/' },
    ],
  },
  {
    id: 'chk-assumption',
    title: '未声明的假设/环境条件或浮点重写规则',
    category: 'spec',
    kind: 'assumption',
    summary: '分析依赖了未登记的环境假设：FP 重写规则、硬件行为、编译器插入的同步、未建模指令等。',
    checkQuestion: '本次证明依赖哪些假设？每个假设是证明过、统计验证过，还是仅凭经验？谁批准、适用范围是什么、失效后会怎样？',
    appliesWhen: '使用快速数学、FP 重写规则、硬件/编译器行为假设、内存模型、非建模指令或架构特性。',
    notAppliesWhen: '全部依赖都由kernel证明或形式模型给出，且无外部行为假设。',
    suggestedObligation: '建立 assumption 注册表，逐条记录证据、批准人、适用范围和失效条件，并在 UI/结论中显示。',
    keywords: ['assumption', 'rewrite rule', 'axiom', 'hardware assumption', 'compiler', '假设', '重写规则', '公理'],
    severityHint: 'high',
    references: [
      { title: 'VeriTile', url: 'https://arxiv.org/abs/2612.23724' },
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
    ],
  },
  {
    id: 'chk-trust',
    title: 'sorry/未批 axiom/工具链/可信基漂移',
    category: 'trust',
    kind: 'coverage',
    summary: '声称已检查但存在 sorry、隐藏 axiom、证明器/比较器/工具链版本变化，或验证对象与最终实现不一致。',
    checkQuestion: '是否存在 sorry、非标准 axiom、自指 spec、陈述被改、工具链/依赖变化、kernel 或反汇编与快照不一致？验收是否独立重放？',
    appliesWhen: '任何形式化验证结论、证明导出、外部检查器、PTX/SASS 验证或跨工具链迁移。',
    notAppliesWhen: '尚未声称任何已验证结论。',
    suggestedObligation: '执行 trust audit：无 sorry、允许的 axiom、陈述/定义哈希不变、比较器重放、工具链/commit 记录；不通过则不得标 verified。',
    keywords: ['sorry', 'axiom', 'trust', 'toolchain', 'comparator', 'soundness', '可信基', '工具链', '重放'],
    severityHint: 'high',
    references: [
      { title: 'VeriTile trust audit', url: 'https://veriinfra-lab.github.io/VeriTile/proofs/trust-audit/' },
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
    ],
  },
  {
    id: 'chk-unsupported',
    title: '未建模指令/未支持特性被误当通过',
    category: 'coverage',
    kind: 'coverage',
    summary: '新 ISA 指令、TMA/tcgen05、编译器/代码生成或硬件特性不在模型覆盖内，verifier 却可能给出通过。',
    checkQuestion: '本次验证覆盖了哪些指令/特性？哪些被建模、哪些被跳过或返回 unknown？代码生成/编译器 lowering 是否在证明范围内？',
    appliesWhen: '使用新硬件指令、编译器生成 PTX/SASS、Triton/Torch 到 PTX 的 lowering、未支持 ISA 或未知特性。',
    notAppliesWhen: '所有指令/路径均在已审计的语义模型内且覆盖矩阵完整。',
    suggestedObligation: '建立指令/特性覆盖矩阵；未覆盖项返回 unknown 而非 pass，并写明验证边界（源级/PTX/硬件）。',
    keywords: ['unsupported', 'unmodeled', 'coverage', 'tcgen05', 'TMA', 'codegen', 'lowering', 'gap', '未支持', '未建模', '覆盖'],
    severityHint: 'high',
    references: [
      { title: 'Revolta', url: 'https://arxiv.org/abs/2612.14258' },
      { title: 'VeriTile', url: 'https://arxiv.org/abs/2612.23724' },
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
    ],
  },
  {
    id: 'chk-hints',
    title: '用户断言/hint/循环不变量本身未经证明或循环依赖',
    category: 'spec',
    kind: 'assumption',
    summary: '把用户提供的 assertion、lemma 或 goal split 当成事实使用，却没有验证 hint 本身，或让其改变结论的语义。',
    checkQuestion: '每个 assertion/hint 是否被单独证明？是否存在循环假设（用待证结论证明自身）？hint 是否引入未声明条件或改变规范陈述？',
    appliesWhen: '验证流程使用 assertion hints、inductive invariants、lemma instances、goal splits 或手工证明脚本。',
    notAppliesWhen: '没有用户提供的 hint，且所有辅助引理都在证明内核中独立检查。',
    suggestedObligation: '把每个 hint 作为独立 proof obligation 检查，验证其不依赖目标结论；记录 hint 来源和作用。',
    keywords: ['assertion', 'hint', 'inductive invariant', 'goal split', 'lemma', 'circular', '断言', '提示', '循环依赖'],
    severityHint: 'medium',
    references: [
      { title: 'TensorLean', url: 'https://arxiv.org/abs/2612.05654' },
      { title: 'VeriTile trust audit', url: 'https://veriinfra-lab.github.io/VeriTile/proofs/trust-audit/' },
    ],
  },
]);

const normalize = (value) => String(value ?? '').toLowerCase();

function scorePattern(pattern, query) {
  const text = normalize(query).trim();
  if (text === '') return 1;
  const tokens = text.split(/[\s,;|/，。；、]+/).filter((token) => token.length > 0);
  const title = normalize(pattern.title);
  const body = normalize([pattern.summary, pattern.checkQuestion, pattern.category, pattern.kind, pattern.appliesWhen, pattern.notAppliesWhen].join(' '));
  const keywords = normalize((pattern.keywords ?? []).join(' '));
  const full = normalize([title, body, keywords, pattern.id].join(' '));
  let score = 0;
  if (tokens.length > 1 || /\s/.test(text)) {
    for (const token of tokens) {
      if (title.includes(token)) score += 5;
      if (keywords.includes(token)) score += 4;
      if (body.includes(token)) score += 2;
    }
  } else if (full.includes(text)) {
    score += title.includes(text) ? 6 : (keywords.includes(text) ? 5 : 3);
  }
  // A short Chinese query can be split into characters by the caller; keep a
  // whole-string fallback for any overlapping two-character concept.
  if (score === 0 && text.length >= 2) {
    for (const keyword of pattern.keywords ?? []) {
      const k = normalize(keyword);
      if (k.length >= 2 && (text.includes(k) || k.includes(text))) score += 2;
    }
  }
  return score;
}

export function searchFormalPatterns(query = '', limit = 20) {
  const max = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Number(limit) : 20));
  const rows = FORMAL_PATTERNS
    .map((pattern) => ({ pattern, score: scorePattern(pattern, query) }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score || a.pattern.id.localeCompare(b.pattern.id));
  const selected = query.trim() === '' ? rows : rows;
  return selected.slice(0, max).map((row) => row.pattern);
}

export function getFormalPattern(id) {
  const wanted = String(id ?? '');
  return FORMAL_PATTERNS.find((pattern) => pattern.id === wanted);
}
