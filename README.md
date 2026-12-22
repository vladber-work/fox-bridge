# Fox Bridge

[![CI](https://github.com/vladber-work/fox-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/vladber-work/fox-bridge/actions/workflows/ci.yml)

Fox Bridge lets Claude use your everyday Firefox. Claude can read pages, click, type, switch tabs and take screenshots, including in tabs you already have open.

It also has a side panel: ask Claude about the page you are on, and allow or deny every action it wants to take.

It has two parts: a Firefox extension and a small local server that speaks the [Model Context Protocol](https://modelcontextprotocol.io) (MCP).

This is an unofficial project. It is not made or endorsed by Anthropic or Mozilla.

![Claude uses the search field on Wikipedia in Firefox, opens an article and answers a question about it](docs/demo.gif)

*A real run with Claude Code. The commands and the answer are unchanged. The chat panel and the orange frame were drawn for the recording, and the pauses are longer so you can read it.*

## How it works

```
Claude  <-- MCP over stdin/stdout -->  server/index.js  <-- WebSocket on 127.0.0.1:17320 -->  Firefox extension  -->  tabs
```

1. Claude starts the server and gets its tools.
2. The extension connects to the server, and they prove to each other that they know the secret key.
3. Claude calls a tool, the server passes the command to the extension, and the extension runs it in a tab.

Every Claude chat starts its own copy of the server, but only one program can own the port. The first copy becomes the **hub**: it owns the port and the connection to Firefox. Other copies become **relays** that send their commands through the hub. When the hub closes, a relay takes its place.

```mermaid
flowchart LR
    A[Claude chat A] -- MCP --> H[Server copy 1: hub]
    B[Claude chat B] -- MCP --> R[Server copy 2: relay]
    R -- WebSocket --> H
    H -- WebSocket --> E[Firefox extension]
    E --> T[Tabs]
```

### Side panel

```
Side panel  -->  extension  <-- WebSocket -->  server (hub)  -->  claude -p  <-- MCP -->  server (relay)  -->  hub  -->  extension
```

The panel sends the question to the server, and the server runs the `claude` program that you already have. That program gets the same Fox Bridge tools as any other chat, with one difference: before each action it calls the `approve` tool. Looking at the tab you asked from, or at a tab Claude opened for this answer, is allowed. For everything else the panel shows Allow, Deny and Allow on this site.

### Project structure

| Path | What it does |
|---|---|
| `extension/manifest.json` | Name, version and permissions |
| `extension/background.js` | Keeps the connection to the server and runs tab commands |
| `extension/content.js` | Runs inside a page: finds elements, clicks, types, scrolls |
| `extension/popup.html`, `extension/popup.js` | Toolbar popup: status, key, port, blocked sites, on/off switch |
| `extension/panel.html`, `extension/panel.js` | Side panel: chat, history, permission buttons |
| `server/index.js` | MCP server, hub and relay logic, permission rules of the side panel |
| `server/panel.js` | Runs `claude` for the side panel |
| `server/test-server.mjs` | Server tests with a fake extension |
| `server/test-firefox.mjs` | Tests of the whole chain in a real Firefox |

## Tools

| Tool | What it does |
|---|---|
| `status` | Tells if Firefox is connected |
| `tabs` | Lists tabs (front window by default), opens, closes and activates them |
| `navigate` | Opens a URL, or goes back and forward |
| `read` | Reads page text (8000 characters at a time), lists up to 100 elements, or finds elements by text |
| `act` | Clicks, types, presses a key or scrolls |
| `screenshot` | Takes a picture of the visible part of a tab |

Tool descriptions and answers are short on purpose, so they take little room in Claude's context.

## Design decisions

**Why a hub and relays?** The simplest design, one server per chat, breaks with two chats: the second copy cannot open the same port. A separate background service would fix that, but the user would have to install and start it. With a hub and relays there is nothing extra to run.

**Why only six tools?** Claude receives tool descriptions as part of its context. A few tools with an `action` or `mode` option need less text than one tool for every action. For the same reason page text comes in parts and tab lists show the front window by default.

**Why element refs?** `read` gives each element a short name such as `ref_12`, and `act` uses that name. This is more reliable than screen coordinates, which change when the page scrolls. Coordinates still work for things without a ref, such as a canvas.

**Why does Claude work in background tabs?** The user can keep browsing while Claude works. Screenshots use `tabs.captureTab`, which does not switch tabs, and the server asks Claude to open its own tab and to activate one only when the user wants to see it. If Firefox has unloaded a tab to save memory, the extension loads it again first.

**Why does the side panel run `claude` instead of calling an API?** It needs no API key in the browser, and Claude Code already knows how to use MCP tools, continue a conversation and ask for permission. It runs without its built in tools, other MCP servers or your settings, so from the panel it cannot reach your files or terminal.

**Who writes the permission question?** The extension does, from the page itself: `Click button "Send" on example.com`. A page may trick Claude, so Claude's own words are not used there.

**Why does the server stop when the key file is damaged?** An empty key would match an empty answer and let anyone in. It is safer to stop than to run without protection.

**Why a handshake instead of sending the key?** Any program can open the port before the real server does. If the extension sent its key, that program could steal it or send commands. So each side sends a random number, and the other side answers with an HMAC of it. The HMAC can only be made with the key but does not reveal it. The extension runs no commands until the server has proved itself.

**Why Manifest V2?** The extension must keep a WebSocket open all the time. Firefox supports persistent background pages only in Manifest V2. In Manifest V3 it [unloads idle background scripts](https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/Background_scripts), and the documentation does not promise that an open WebSocket prevents this.

## Setup

You need Firefox 142 or newer, Node.js 22.9 or newer, and Claude Code or the Claude desktop app. Daily use was tested on macOS only. The automated tests also pass on Linux.

### 1. Install the server

```bash
git clone https://github.com/vladber-work/fox-bridge.git
cd fox-bridge/server
npm install
```

### 2. Connect it to Claude

**Claude Code:**

```bash
claude mcp add -s user fox-bridge -- node /full/path/to/fox-bridge/server/index.js
```

**Claude desktop app:** open Settings, Developer, Edit Config, and add this to `claude_desktop_config.json`. If the app cannot find `node`, use the full path that `which node` prints.

```json
{
  "mcpServers": {
    "fox-bridge": {
      "command": "node",
      "args": ["/full/path/to/fox-bridge/server/index.js"]
    }
  }
}
```

Restart Claude. It starts the server by itself.

### 3. Load the extension

1. Open `about:debugging#/runtime/this-firefox` in Firefox.
2. Click "Load Temporary Add-on" and pick `extension/manifest.json`.
3. Click the Fox Bridge icon. It should say "Connected".

Firefox removes temporary extensions when it restarts. To keep it, see [Permanent install](#permanent-install).

### 4. Set the key (not needed on macOS)

On macOS the server writes the key to Firefox's managed storage folder, and the extension picks it up by itself. The popup shows "Set automatically".

On other systems, copy the key from `~/.fox-bridge/token`, paste it into the popup and click Save.

### Updating

Server 0.4.0 and extension 0.3.0 changed how they connect, so update both together and restart every Claude app.

### Try it

Ask Claude: "List my Firefox tabs" or "Read the page I have open in Firefox".

### Use the side panel

You need Claude Code on this computer, signed in, extension 0.4.0 and server 0.5.0. In Firefox open View, Sidebar, Fox Bridge. The panel works while at least one Claude app with Fox Bridge is running, because that app starts the server.

Questions from the panel use your own Claude Code account.

### Settings

All settings are optional environment variables.

| Variable | Default | What it does |
|---|---|---|
| `FOX_BRIDGE_PORT` | `17320` | Port for the local WebSocket. Use the same value for every Claude app |
| `FOX_BRIDGE_HOME` | `~/.fox-bridge` | Folder for the key. With a custom folder, paste the key and port into the popup by hand |
| `FOX_BRIDGE_CLAUDE` | `~/.local/bin/claude`, then `claude` | Path of the program that answers the side panel |

Set them where you register the server: `-e FOX_BRIDGE_PORT=18000` in `claude mcp add`, or `"env"` in the desktop config. A `.env` file (see `server/.env.example`) is read only by `npm start`.

### Permanent install

Firefox keeps only extensions signed by Mozilla. To sign your own copy:

1. Change the `id` in `extension/manifest.json` and `EXTENSION_ID` in `server/index.js` to the same new value. The current id belongs to the author's signed copy.
2. Run `npm run lint` and `npm run build` in `server/`.
3. Upload the archive from `web-ext-artifacts/` to the [Developer Hub](https://addons.mozilla.org/developers/) and choose "On your own".
4. Open the signed `.xpi` file in Firefox.

## Security

Fox Bridge gives an AI access to a browser where you are signed in. Please read this part before you use it.

**What protects you**

* **Local only.** The server listens on `127.0.0.1`, so other computers cannot connect to it.
* **Secret key.** Both sides of every connection must prove that they know a random 48 character key. The key itself is never sent. The server creates it on first run in a file that only your user can read. The key is never stored in this repository. If the key file is empty or damaged, the server refuses to start.
* **Origin check.** Browsers add an Origin header to WebSocket requests. The server rejects regular web pages, even if they know the key.
* **Blocked sites.** Add your bank or email in the popup and click Save. Claude cannot read, control, screenshot or open these sites and their subdomains, and the tab list hides their titles and addresses. The list is empty at first.
* **No typing into password fields.** The extension refuses to do it.
* **Allow or Deny.** In the side panel every click, typed text and opened page needs your click first. You can also allow one whole site: then Claude acts there without asking, which includes sending forms, until you start another chat or close the panel. In other Claude apps, their own permission settings decide.
* **Off switch.** Uncheck "Allow connection" in the popup and click Save to disconnect.

**What the extension can access**

| Permission | Why it is needed |
|---|---|
| `tabs` | See tab titles and URLs, open, close and switch tabs |
| `<all_urls>` | Read and control pages on any site, take screenshots |
| `storage` | Keep the key, port, on/off setting, blocked sites and the last 20 side panel chats |

Page text, tab titles, URLs and screenshots that Claude asks for are sent to Claude. The extension sends data only to the local server.

Side panel chats can contain text from pages. Firefox keeps the last 20, and History has a button that deletes them. Claude Code keeps its own copy in `~/.claude/projects`, which that button does not delete. Chats from private windows are not added to the history in Firefox.

**Risks to know about**

* **Prompt injection.** A web page can contain text that tries to give Claude orders. Review actions before you approve them, and block sites with email, money or private data. The list of blocked sites checks the address of the tab. It does not cover a blocked site shown inside a frame on another page, and a click on another site can still open a blocked site, but Claude cannot see or use it there.
* **Programs on your computer.** A program that runs as your user can read the key file. The key does not protect you from malware. A program that cannot read the key file, for example one started by another user, can still take the port first. It cannot get the key or send commands, but it can stop Fox Bridge from connecting.

## Limits and known issues

* Clicks and key presses are synthetic. Some sites, especially ones with bot protection, may ignore them.
* Extensions cannot run on Firefox's own pages (`about:...`) or on addons.mozilla.org.
* A screenshot shows only the visible part of a page.
* Firefox slows down some work in background tabs, so a few sites may load or animate slowly there.
* Content inside iframes and Shadow DOM (used by some web components) is not read.
* Some sites replace a field when it gets focus (Wikipedia search, for example). Find the element again after the first click.
* The side panel answers one question at a time, also with several windows.
* The server must run on the same computer as Firefox. Claude on the web cannot use it.

## Troubleshooting

Ask Claude for the Fox Bridge status. It tells what is wrong:

| Message | What to do |
|---|---|
| Waiting for Firefox | Open Firefox, click the Fox Bridge icon and check the status in the popup |
| Port is used by another program | Close that program, or choose another port with `FOX_BRIDGE_PORT` |
| Uses a different key or an older version | Restart all Claude apps and use the same `FOX_BRIDGE_HOME` in each |
| The user blocked this site | Remove the site from the list in the popup if Claude should use it |
| The Fox Bridge program is too old for the panel | Update the server to 0.5.0 or newer and restart all Claude apps |
| Extension is too old | Install extension 0.3.0 or newer |

If Claude says that the server failed to start, look for "key file is empty or damaged" in the server log. Delete the key file and restart Claude to get a new key.

## Development

Run these in `server/`:

```bash
npm test               # server tests with a fake extension, Firefox is not needed
npm run test:firefox   # tests in a real Firefox, without a window
npm run lint           # check the extension with Mozilla's web-ext
npm run build          # pack the extension into web-ext-artifacts/
```

The server tests check the handshake, the key (including two copies that start at the same moment), the Origin check, the list of tools, the permission rules, the hub and relay, what happens when the hub closes, a busy port, and a clean exit. They use a temporary folder and a free port, so they do not touch your real key.

The Firefox tests start Firefox with a new empty profile and a temporary copy of the extension. The real server, the real extension and a local web page work together. Only Claude is replaced, by a test client and a small fake `claude` program. If Firefox is not in the usual place, set its path in the `FIREFOX` variable.

GitHub Actions runs the server tests on Linux and macOS, runs the Firefox tests on Linux and checks the extension on every push to `main` and on pull requests.

## License

[MIT](LICENSE)
