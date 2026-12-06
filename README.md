# Skeletch

A low-fidelity wireframe editor for sketching UI layouts in the browser. Built with React, TypeScript, and Vite — no extra runtime dependencies.

**[Open Skeletch →](https://alfredofloresnt.github.io/skeletch/)**

## Features

- **Icon tool rail** — place rectangles, circles, triangles, lines, and text from a compact left toolbar; bottom icons open drawers for Components, Document, Artboards, and Layers
- **Shapes & widgets** — atomic shapes plus composed UI: image (rect + diagonals), input, search, button, checkbox, switch, slider, dropdown, card, slideshow, and grid
- **Multi-artboard canvas** — place multiple boards (Phone / Tablet / Desktop / custom sizes) on one infinite stage; create boards from the Artboards drawer; drag elements between boards
- **Document drawer** — design variables (color/number, bindable to Fill, font size, corner radius)
- **Custom components** — save a selection as a reusable component from Layers, Components, or Inspector; stored in the `.wireframe` and placeable from Components
- **Groups & layers** — group elements, double-click to edit inside a group, reorder layers for the active board, and control depth in the inspector
- **Inspector** — position, size, text, stroke, fill, opacity, corner radius, and layer depth
- **Align & distribute** — align the selection's left/center/right/top/middle/bottom edges (a single element or group aligns to its artboard), or space three or more evenly; groups move as one and locked elements stay put
- **Undo / redo** — every edit is an undo step; Redo sits beside Undo in the toolbar
- **Autosave** — the document is kept in the browser (IndexedDB) and restored on reload; **New document** starts over with one empty artboard (undoable). Add `?nosave` to the URL to skip both restore and saving
- **Portable files** — save and open `.wireframe` JSON documents (v2 multi-artboard; includes variables and components; v1 files migrate); export the active artboard as PNG, or several selected artboards as a ZIP of PNGs

## Shortcuts

| Action | Keys |
| --- | --- |
| Pan | Space + drag, or middle-mouse drag |
| Zoom | Scroll |
| Multi-select | Shift or ⌘/Ctrl + click, or drag on empty space (marquee) |
| Multi-select artboards | Shift or ⌘/Ctrl + click an artboard name (canvas or Artboards panel) |
| Undo | ⌘/Ctrl + Z |
| Redo | ⌘/Ctrl + Shift + Z, or Ctrl + Y |
| Save .wireframe | ⌘/Ctrl + S |
| Copy / Paste | ⌘/Ctrl + C / V |
| Duplicate | ⌘/Ctrl + D |
| Bring forward / Send backward | ⌘/Ctrl + ] / ⌘/Ctrl + [ |
| Group / Ungroup | ⌘/Ctrl + G / ⌘/Ctrl + Shift + G |
| Nudge | Arrow keys (Shift for 8px) |
| Delete | Delete / Backspace (elements, or selected artboard) |
| Clear selection | Esc |

## Develop

```bash
npm install
npm run dev
```

App: [http://localhost:5173/skeletch/](http://localhost:5173/skeletch/)

```bash
npm run build    # production build → dist/
npm run preview  # preview the production build
npm run lint     # oxlint
```

## Live agent (MCP)

`mcp/server.ts` is an [MCP](https://modelcontextprotocol.io) server that lets an AI agent read and edit the document open in your browser while you watch. Every change it makes is a normal undo step (⌘Z); a `batch` of edits is a single step.

```text
agent ⇄ (MCP, stdio) ⇄ node mcp/server.ts ⇄ (WebSocket, 127.0.0.1:7331) ⇄ Skeletch tab
```

1. Run `npm run dev` and open the app. In dev it connects to the server on its own; on the deployed site, choose **Agent prompt → Connect live agent (MCP)**. A green dot on the Agent button means it's connected.
2. Register the server with your agent. Claude Code picks up the project's `.mcp.json` automatically; other clients can run `node mcp/server.ts` (Node 24+) from the repo root.

Tools:

- **Read**: `get_status`, `get_guide` (works without a tab), `get_document` (an outline by default; `detail: "compact"` or `"full"` for more), `get_elements` (full records by id, or search by text, name, type, group kind or region), `get_selection`, `screenshot` (whole artboard, or cropped to ids or a region, at a chosen scale), `check_layout` (clipped, overlapping or low-contrast text, off-artboard and tiny elements, fonts that did not load), `measure_text`, `list_widgets`.
- **Edit**: `add_elements` (text boxes size themselves to their text), `update_elements`, `delete_elements`, `transform_elements` (move or resize several elements as one), `duplicate_elements` (with `count` for lists and grids), `arrange_elements` (align and distribute), `group_elements`, `ungroup`, `reorder_elements`, `insert_widget` (size, placement and labels), `create_component`, `delete_component`, `add_artboard` (also copies an artboard), `update_artboard`, `delete_artboard`, `set_variable`, `delete_variable`, `select` (pans the view to what it selects), `batch`, `replace_document`, `undo`, `redo`.
- **Files**: `open_document`, `save_document` and `export_png` read and write `.wireframe` and `.png` files on disk directly, so documents and images never pass through the conversation. Relative paths resolve against the server's working directory.

Wherever a tool takes element ids, a group id works too and stands for all its members. Invalid input (unknown fields, bad colors, unknown variable ids) is an error that changes nothing, and edits report the boxes they produced plus warnings such as clipped text.

Several agent sessions can share one tab: the first server to start owns the port and the others relay through it (`get_status` shows each one's role); when the owner exits, another takes over and the tab reconnects. The bridge only listens on `127.0.0.1` and only accepts pages from `localhost` or the GitHub Pages site (add more with `SKELETCH_ALLOWED_ORIGINS`). Change the port with `SKELETCH_MCP_PORT` and open the app with `?agentPort=<port>`. If several tabs are open, the most recently connected one receives commands. After updating Skeletch, reload the tab so it speaks the same protocol as the server; `get_status` says when it does not. To let an agent work on a scratch document without touching your autosaved one, open the app with `?nosave`.

## Deploy


Demo: https://alfredofloresnt.github.io/skeletch/
