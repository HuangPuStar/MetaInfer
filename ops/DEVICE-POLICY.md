# OpenSandbox 物理卡选择：可选站点升级

**此补丁未自动部署。** 只面向已审核的 `pclab27` 版本；`pclab19` 与其他站点不可照搬。未升级的站点仍支持普通的按数量申请。只有集群管理员确认维护窗口后才应变更共享站点。

1. 确认站点没有正在运行、排队或清理状态未知的沙箱。备份 `bridge.py`、`adapter/dcu_adapter.py` 与 `adapter/launch.py`。对照插件 `host/sandbox-targets.js` 中的原始 SHA-256；有不同则停止。
2. 在站点代码的离线副本中审阅并应用 `opensandbox-pclab27-device-policy.patch`（统一差异，路径层级 `-p1`）。核对结果与 `host/sandbox-targets.js` 的 `pinned27` 哈希组。不要关闭或绕过原有代码、目录、挂载、身份和设备校验。
3. 补丁给该站点的 GPU 创建请求增加 `metainfer.card_policy`。所有使用该原生适配器的 GPU 客户都需要兼容此字段：不限制时为 `auto`，受限时为经过校验的物理编号集合。需要先确认上游会原样透传元数据，缺失时原生服务拒绝而非选任意卡。若站点还服务于不兼容客户端，请勿切换。
4. 由管理员按站点发布流程同时切换 Bridge 和原生服务，重启原生服务。DSH Host 环境配置 `METAINFER_PCLAB27_DEVICE_POLICY=1` 后由操作者重启 DSH。该开关仅选择预先固定的代码哈希，不信任外部代码路径。`health.executionModes.sandboxDeviceSelection` 表示已选择此协议；真正执行前还要通过代码校验与原生能力协商。
5. 在 DSH 内用获授权的空闲物理卡做验收，核对绑定的 `renders` 和 `bdfs`，然后核验释放。单任务仍限 4 卡。需要回滚时先停止新任务，确认资源均已释放，再恢复三份原文件与原生服务并撤销该环境变量。不要混用新旧版本。

## 隔离验证

- `bash tests/dsh/check.sh`：默认只用隔离的 DSH headless，不启用站点传输，不发起模型或计算请求。
- `METAINFER_CHECK_SITE_PATCH=1 bash tests/dsh/check.sh`：只在本站三份脚本的私有临时副本上验证补丁、校验值与 Python 语法；不调用原生服务。
- `METAINFER_CHECK_CARD5=1 bash tests/dsh/check.sh`：仅限本站授权情况下，核对物理 5 号卡（`renderD133`，PCI `0000:b5:00.0`），只检查隔离环境可见设备，不跑算子。此开关不参与产品配置。
