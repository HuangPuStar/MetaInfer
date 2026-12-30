# Selection model

Status: implemented (`client.js`), probes in `scripts/dag-canvas-selftest.mjs`,
`scripts/confirm-flow-selftest.mjs`.

## Two different things

| concept | state | changes when |
|---|---|---|
| **anchor** (`selectedId`) | the node whose lineage/inspector is shown | any click, jump, rail pick, created node |
| **membership** (`selectedIds`, a Set) | the nodes the actions apply to | explicit selection gestures only |

The bug this document exists for: `setSelectedId` used to set
`selectedIds = new Set([id])`. Every focus path (rail click, search jump, WAL jump,
deep link, node created) therefore collapsed a careful multi-selection to one node.
Focus must never change membership.

## Canvas tools

| tool | icon | behaviour |
|---|---|---|
| 普通 (pointer) | 🖱 | click a card selects **only** it; blank click clears; blank drag pans; card drag moves/pins it |
| 选择 (select) | ⬚ | click adds/focuses; marquee replace/add/subtract; blank click keeps |
| 平移 (pan) | ✋ | left drag pans everywhere |

Middle/right/space drags pan in every tool; one-finger touch drag pans; Ctrl/⌘+wheel
zooms and a plain wheel pans. The tool is remembered per browser
(`dsw.metainfer.canvasTool`).

## Click policy (canvas)

| gesture | effect |
|---|---|
| plain click on a card | **add** it to the selection and focus it (never removes) |
| plain click on an already selected card | keep the selection, focus the card |
| Shift+click | add (same as plain; reserved for range later) |
| Cmd/Ctrl+click | toggle membership of that card |
| Alt/Option+click | remove that card from the selection |
| click on blank space | nothing — the selection survives |
| marquee, non-empty | replace, unless Shift (add) / Alt (subtract) |
| marquee, empty | nothing — a miss is not a clear |
| right click | never changes membership (not even the anchor); opens the menu |
| double click | opens the detail window; the first click of the pair follows the plain-click rule |
| touch tap | plain click; touch drag pans |
| lock on | canvas gestures do not change the selection; the tray and menu still work |
| Esc | clears the selection (keyboard shortcut, documented) |

## Explicit membership actions

- tray row `✕` — remove one node;
- context menu: 只选中此节点 / 加入选择 / 从选择中移除 / 清空选择;
- marquee with Shift / Alt;
- applying a view, picking a collection, or clicking question anchors — these are
  explicit "make this the selection" commands and replace it;
- search / WAL / rail / favorites jumps — **focus only**: they move the anchor and
  seed the selection only when it is empty, because navigating must not grow the set
  that Ask/Collection/Save-view will later act on.

## Audit: every place membership can change

| site | behaviour |
|---|---|
| `applySelection` (workspace) | replace; only called by explicit commands (view apply, collection pick, question anchors, clear, tray remove) |
| `clearSelection` | replace with empty; only the menu and Esc |
| `setSelectedId` | anchor only; seeds `[id]` when the selection is empty |
| stale ids | pruned when the node is no longer in the project (replay subsets keep them) |
| document Escape | clears the selection only when focus is not in a field/window/menu and the set is not locked |
| `selectionAfterFocus` | pure helper behind `setSelectedId` / `jumpToNode`; union, never collapse |
| `DagCanvas.applyCardClick` | the single click policy (endDrag and onClick both call it) |
| `DagCanvas` marquee | replace/add/subtract, empty marquee is a no-op |
| `DagCanvas` context menu | never writes membership or the anchor; menu items call `onSelectionAction(action, nodeId)`; the canvas `onSelect` hook is anchor-only |
| `jumpToNode` | anchor + seed only when empty |
| `jumpToNode` | anchor + add (search, WAL, rail, favorites) |
| `NodeRail` click | `jumpToNode` |
| deep link (`resolveDeepLinkSelection`) | anchor (+ seed when empty) |

## Tests that guard this

- `dag-canvas-selftest`
  - clicking a card keeps the whole selection (sticky)
  - alt+click removes one card
  - empty marquee keeps the selection (implicitly via sticky click)
  - focus helper: adds, keeps, seeds, keeps on null anchor
- `confirm-flow-selftest`
  - applying a two-node view selects two
  - clicking a node in the rail keeps both selected

## Batch operations on the selection

- **batch tag** — tray button or context menu; one `prefix:name=value` is applied to
  every selected node (`attribute.set` per node);
- **select by query** — `GET /node-query` (status/kind/text/tag) drives the query
  window: preview count, then replace the selection or append to it. The same query is
  exposed to agents as `node_query`.

## Selection workspace (floating window)

The bottom bar is a pill (`已选 N`, click opens the window). The window
`SelectionWindow` is the selection's home:

- **list**: every selected node (status, title, id); click focuses, × removes;
- **query**: status / text / tag, preview count, then 选中匹配 (replace) or 追加到选择;
- **batch actions**: 打标签, 提问, 保存视图, 收藏, 复制 ID, 清空;
- **lock**: freeze canvas selection changes while inspecting.

The same window is reachable from the toolbar (☑ N) and stays in sync with the
canvas because it renders the live selection set.

## Conversation nodes (question thread)

The thread window lists the nodes the conversation is about: the question's anchors
plus any `node` refs cited as evidence in answers. Clicking a row opens that node's
detail window (another entry point, next to the canvas). Right-clicking a row opens
the **same node menu as the DAG** — `nodeMenuItemsOf` builds the items for both, and
`FloatingNodeMenu` renders them at the cursor with the canvas CSS.
