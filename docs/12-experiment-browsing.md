# 实验浏览：选择、切片、簇与检索

> 目标：让人**快速 get 实验全貌**，不在历史里迷失；人机异步，人不阻塞系统，系统不打断人。

## 1. 三个原语，不要合成一个

| 原语 | 是什么 | 基数 | 例子 |
|---|---|---|---|
| **attribute（tag）** | 无身份的描述 | 多值、开放 | `topic:tn`、`sys:priority=0`、`agent:alias=方案A` |
| **collection（簇）** | 有身份、可嵌套的集合 | 多对多 | "TN 优化"、"200µs 可达性" |
| **slice（视图）** | 查询 + 呈现，不落成员 | 派生 | "灵感箱"、"本周人类提问" |

- `priority / status / kind / parent` 是**一等类型字段**（有约束），同时向 attribute 层做**只读投影**；
- 簇是 collection 对象，成员关系落表；
- tag 自由但有命名空间；
- slice 是纯查询，不产生副作用。

## 2. 优先级：有符号整数，越小越优先

```
priority: int32        // ORDER BY priority ASC, created_at ASC, id ASC
```

| 数值 | UI 别名 |
|---|---|
| -1000 | 紧急 |
| -500 | 高 |
| **0** | **普通（默认）** |
| 500 | 低 |
| 1000 | 暂缓 |

- 任意整数合法；非锚点值直接显示数字；
- 旧枚举映射：`p0→-1000, p1→-500, p2→0, p3→500, deferred→1000`；
- API 接受旧字符串，写库存整数。

## 3. 属性与命名空间

```sql
attribute (
  subject_type, subject_id,     -- node | result | question | collection | commit | idea
  key,                          -- 'sys:priority' | 'user:topic' | 'agent:alias' | 'sys:collection/<id>'
  value,                        -- 数字 / 字符串 / 引用
  by, at, op                    -- 追加式：set / add / remove
);
-- 索引：(subject_type, subject_id, key) 与 (key, value, subject_id)
```

命名空间注册表（防前缀爆炸的唯一硬约束）：

```
namespace {
  prefix: 'sys:priority',
  cardinality: single | multi,
  type: number | ref | text,
  visibility: visible | hidden,
  writableBy: [human, lead, agent],
  mode: observe | warn | reject,   // 未注册前缀的处理
  projection: true                 // 只读投影，真源是字段
}
```

规则：

- **未注册前缀按 `mode` 处理**（默认 `warn` 记录 + 标记 `unclassified`，不阻塞）；
- 系统属性默认 `hidden`，UI 有"显示系统属性"开关，审计页始终可见；
- **不设 tag 数量上限**：UI 折叠、查询分页、超阈值只记事件不拒绝。

## 4. 簇：两张表 + 动态查询

```sql
collection (
  id, project_id, name,
  kind,        -- 'static' | 'dynamic'
  query,       -- dynamic 专用：{kind?, tags?, status?, priority?, text?}
  created_by, created_at
);

membership (
  collection_id, member_type, member_id,
  added_by, added_at,
  PRIMARY KEY (collection_id, member_type, member_id)
);
CREATE INDEX membership_by_member ON membership(member_type, member_id, collection_id);
```

- 多级：`member_type='collection'` 即嵌套；插入前用递归 CTE 查环；
- **dynamic 不写 membership**：读时求值，永不脱同步；
- 簇归属对 tag 层做只读投影 `sys:collection/<id>`；
- 自动簇**不内置调度**：由用户自己添加的后台 agent 调 `collection.create` 产生；host 只提供 API + WAL。

API：`collection.create / rename / add / remove / nest / setQuery / get / list`。

## 5. 切片（slice）

```
slice {
  id, name,
  query: { kinds?, tags?, status?, priority?, text?, timeRange? },
  presentation: canvas | list | board | table,
  layout: dag | timeline | columns | manual,
  pins: { subjectId: {x,y} },       // 手工坐标，按切片隔离
  visiblePlanes: [code|record|collection|inquiry]
}
```

- **灵感箱 = 内置切片**：`query={kind:idea}` + `presentation:list`；
- 同一个节点在不同切片里可以有不同坐标（"不同角度摆放"）；
- 切片按项目存储，可命名、复制、分享。

## 6. 选择：稳定、可见、可恢复

| 操作 | 行为 |
|---|---|
| 左键空白拖动 | **框选** |
| 空格+拖动 / 中键拖动 | 平移 |
| 点空白 | **不清空选择** |
| `Esc` | 清空（可撤销） |
| 单击节点 | 替换选择 |
| `⌘/Ctrl`+点击 | 增减 |
| `Shift`/`Alt`+框选 | 追加 / 减去 |
| 锁定选择 | 锁定后点击与框选都不改变选择 |

可视化：选择条（类型计数 + 前几项）、聚焦选择、`[` `]` 循环定位、迷你地图标记、屏幕外方向指示。

## 7. 收藏与搜索

- `favorite { subjectType, subjectId, note?, by, at }`，按项目存储；`*` 切换；
- 收藏面板 + 顶栏收藏条；`favorite:true` 可作为切片条件；
- `⌘K` 全局搜索：节点标题/别名/报告正文、簇、问题、提交、术语；前缀过滤 `status:` `tag:` `favorite:` `collection:`。

## 8. WAL（全量过程，可回放）

```
attribute.set/add/remove
collection.created/renamed/member.added/member.removed/nested/query.changed
slice.saved/updated/pin.changed
favorite.added/removed
idea.created/idea.promoted
question.created/answered/refs/resolved
```

选择集是本地 UI 状态，不入 WAL；"基于选择做了什么"全部入 WAL。

## 9. P0 范围（本次实现）

1. 多选状态（Set）+ 框选 + 追加/减选；
2. 选择稳定性：空白点击不清空、`Esc` 清空、锁定；
3. 聚焦选择、循环定位、选择条；
4. 迷你地图上的选择标记；
5. 平移改为空格/中键（左键让位给框选）。

收藏与搜索在 P0.1；簇/切片在 P1；问题在 P2。

## 10. 验收（探针）

- 框选命中矩形内全部节点，矩形外不变；
- Shift 追加、Alt 减去；
- 空白点击后选择不变；
- `Esc` 清空；
- 锁定后框选/点击不改变选择；
- 选择在缩放、平移、切换节点详情后保留；
- 10k 节点下框选一帧内完成，不触发 React 逐节点渲染。
