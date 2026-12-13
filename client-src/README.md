# MetaInfer Web client

`entry.js` 是 DSH 的惰性 `ModuleLoader` 工厂模板；`scripts/build-client.mjs` 中按依赖和初始化顺序列出各功能单元。单元为共享工厂作用域的源码片段，不是独立运行的应用。不要在单元顶层启动服务、挂载 DOM、调用实验或引入第二份 React。Host 只需分发生成后的 `client.js`。

- 新建项目、对话创建：`execution-choice.js`、`project-wizard.js`、`project-intake.js`。
- 物理卡约束：`device-policy.js` 负责输入、预检和摘要。真实分配授权、占用与最终校验始终由 Host 负责。`settings-model.js` 只在用户改动策略后发送字段；传 `null` 表示显式清空。
- 工作区与 DAG：`workspace.js`、`dag-scene.js`、`dag-canvas.js`、`node-inspector.js`、`resource-editor.js`。
- 本地化文案只改 `locale/zh.json` 和 `locale/en.json`。`diagnostics.js` 的降级诊断只接受静态操作名，不要传入会话、路径、凭据、错误原文、响应或用户输入。

在仓库根目录运行 `node scripts/build-client.mjs` 更新单文件入口，或运行 `node scripts/build-client.mjs --check` 只比较，不改文件。构建器只读取源码和 JSON，不评估或运行插件；功能验证请在 DSH 内完成。新增 `.js` 单元必须显式加入构建清单，遗漏会导致构建失败。
