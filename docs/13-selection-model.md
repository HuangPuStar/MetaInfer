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
| right click | never changes membership; opens the menu |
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
- search / WAL / rail / favorites jumps — **add** the target (focus is not a clear).

## Audit: every place membership can change

| site | behaviour |
|---|---|
| `applySelection` (workspace) | replace; only called by explicit commands (view apply, collection pick, question anchors, clear, tray remove) |
| `clearSelection` | replace with empty; only the menu and Esc |
| `setSelectedId` | anchor only; seeds `[id]` when the selection is empty |
| `selectionAfterFocus` | pure helper behind `setSelectedId` / `jumpToNode`; union, never collapse |
| `DagCanvas.applyCardClick` | the single click policy (endDrag and onClick both call it) |
| `DagCanvas` marquee | replace/add/subtract, empty marquee is a no-op |
| `DagCanvas` context menu | never writes membership; menu items call `onSelectionAction(action, nodeId)` |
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
