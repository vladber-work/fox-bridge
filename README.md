# Fox Bridge

[![CI](https://github.com/vladber-work/fox-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/vladber-work/fox-bridge/actions/workflows/ci.yml)

Fox Bridge lets Claude use your everyday Firefox. Claude can read pages, click, type, attach files, switch tabs and take screenshots, including in tabs you already have open.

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

### Project structure

| Path | What it does |
|---|---|
| `extension/manifest.json` | Name, version and permissions |
| `extension/background.js` | Keeps the connection to the server and runs tab commands |
| `extension/content.js` | Runs inside a page: finds elements, clicks, types, attaches files, scrolls |
| `extension/blocked.js` | The rule for blocked sites, used by both scripts |
| `extension/popup.html`, `extension/popup.js` | Toolbar popup: status, key, port, blocked sites, on/off switch |
| `server/index.js` | MCP server, hub and relay logic |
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
| `upload` | Puts a file from your uploads folder into a file field |
| `screenshot` | Takes a picture of the visible part of a tab |

Tool descriptions and answers are short on purpose, so they take little room in Claude's context.

## Design decisions

**Why a hub and relays?** The simplest design, one server per chat, breaks with two chats: the second copy cannot open the same port. A separate background service would fix that, but the user would have to install and start it. With a hub and relays there is nothing extra to run.

**Why only seven tools?** Claude receives tool descriptions as part of its context. A few tools with an `action` or `mode` option need less text than one tool for every action. `upload` is separate from `act`, so you can allow clicks for a whole chat and still be asked about every file. For the same reason page text comes in parts and tab lists show the front window by default.

**Why element refs?** `read` gives each element a short name such as `ref_12`, and `act` uses that name. This is more reliable than screen coordinates, which change when the page scrolls. Coordinates still work for things without a ref, such as a canvas.

**Why does Claude work in background tabs?** The user can keep browsing while Claude works. Screenshots use `tabs.captureTab`, which does not switch tabs, and the server asks Claude to open its own tab and to activate one only when the user wants to see it. If Firefox has unloaded a tab to save memory, the extension loads it again first.

**Why can Claude upload files from one folder only?** A web page can contain text that tells Claude to attach a private file. An instruction to Claude is not a protection against this, because such a text tries to make Claude ignore its instructions. So the server decides: it takes a file name, not a path, and compares it with the names in the folder.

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

Update the server and the extension together, and restart every Claude app. Server 0.6.0 and newer need extension 0.5.3 or newer, and uploads need extension 0.6.0.

### Try it

Ask Claude: "List my Firefox tabs" or "Read the page I have open in Firefox".

### Attach files

Put the file into the `Fox Bridge Uploads` folder in your home folder and ask Claude: "Attach resume.pdf to this form". The server creates the folder when Claude attaches a file for the first time. You can also create it yourself.

### Settings

All settings are optional environment variables.

| Variable | Default | What it does |
|---|---|---|
| `FOX_BRIDGE_PORT` | `17320` | Port for the local WebSocket. Use the same value for every Claude app |
| `FOX_BRIDGE_HOME` | `~/.fox-bridge` | Folder for the key. With a custom folder, paste the key and port into the popup by hand |
| `FOX_BRIDGE_UPLOADS` | `~/Fox Bridge Uploads` | The only folder from which Claude can attach files |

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
* **Blocked sites.** Add your bank or email in the popup and click Save. Claude cannot read, control, screenshot or open these sites and their subdomains, the tab list hides their titles and addresses, and links and frames on other pages do not show their addresses. The list is empty at first.
* **No typing into password fields.** The extension refuses to do it.
* **Uploads from one folder.** Claude can attach only files that lie in the uploads folder itself, up to 20 MB. The server refuses paths, symbolic links, Finder aliases, names that start with a dot, and folders inside it. Claude must also name the site, so you see the file and the site when your program asks for permission. The extension refuses if the tab shows another site, or if the page or the field has changed since the chat that uploads got the list of fields.
* **A question before every upload.** Claude Code 2.1.199 and newer asks you about each file, even if you turned off all other questions. If nobody can answer, it does not upload. Older versions and other programs may not know this rule.
* **Off switch.** Uncheck "Allow connection" in the popup and click Save to disconnect.

**What the extension can access**

| Permission | Why it is needed |
|---|---|
| `tabs` | See tab titles and URLs, open, close and switch tabs |
| `<all_urls>` | Read and control pages on any site, take screenshots |
| `storage` | Keep the key, port, on/off setting and blocked sites |

Page text, tab titles, URLs and screenshots that Claude asks for are sent to Claude. Claude also sees the names of the files in the uploads folder. The extension sends data only to the local server. When Claude uploads a file, the extension puts it into the page, and the site gets it.

**Risks to know about**

* **Files in the uploads folder.** A page can try to trick Claude into attaching a file from this folder to the wrong site. Many sites send a file as soon as it is attached. The site that you see in the question is the page, but its form may send the file to another address. Some chats keep one address for all conversations. There Fox Bridge does not notice that another conversation is open, so check who is on the screen before you allow the upload. Keep only files there that you want to upload now, and do not choose "always allow" for `upload`. An assistant that can write files on your computer can also put files into this folder.
* **Prompt injection.** A web page can contain text that tries to give Claude orders. Review actions before you approve them, and block sites with email, money or private data. The list of blocked sites checks the address of the tab. It does not cover a blocked site shown inside a frame on another page, and a click on another site can still open a blocked site, but Claude cannot see or use it there.
* **Programs on your computer.** A program that runs as your user can read the key file. The key does not protect you from malware. An assistant that can run commands on your computer is such a program too: it could send commands to the port itself, and then neither the uploads folder nor the question before an upload would stop it. A program that cannot read the key file, for example one started by another user, can still take the port first. It cannot get the key or send commands, but it can stop Fox Bridge from connecting.

## Limits and known issues

* Clicks and key presses are synthetic. A click first moves the mouse to the element and then sends the same events as a real one, so menus that open under the mouse work too. But a page can check that an event does not come from a person (`isTrusted`), and an extension cannot change that. Some sites, especially ones with bot protection, ignore such clicks. Click there yourself.
* Firefox blocks windows that a page opens with a script after such a click, like many "Sign in with" windows, and Claude does not notice it. Click there yourself, or allow popups for the site. Links to a new tab work: the extension opens them in the background.
* Extensions cannot run on Firefox's own pages (`about:...`) or on addons.mozilla.org.
* Text in a PDF is not read, and Claude cannot scroll it. Claude can open a page of the PDF by its number and take a screenshot. A PDF from your disk (`file://`) cannot be opened this way, so attach it to the chat.
* Claude attaches one file at a time, and a new file replaces the one in the field. Some pages create the file field only while the file window opens, or accept only files that you drop on them. Attach the file yourself there, and also when a page has several file fields and Fox Bridge cannot tell them apart. This happens, for example, when the headings and the fields are all in one block.
* A screenshot shows only the visible part of a page.
* Firefox slows down some work in background tabs, so a few sites may load or animate slowly there. Drop-down lists made with some popular libraries, for example MUI, Ant Design and react-select, show up only when the tab is visible. If a click in a background tab has changed nothing, Claude is told about this. Let it activate the tab then.
* Content inside iframes and Shadow DOM (used by some web components) is not read, and Claude cannot click or type there. Claude sees the address of an iframe and can open it in its own tab. This works for many embedded forms, but some, like payment fields, work only inside their page.
* Some sites replace a field when it gets focus (Wikipedia search, for example). Find the element again after the first click.
* The server must run on the same computer as Firefox. Claude on the web cannot use it.

## Troubleshooting

Ask Claude for the Fox Bridge status. It tells what is wrong:

| Message | What to do |
|---|---|
| Waiting for Firefox | Open Firefox, click the Fox Bridge icon and check the status in the popup |
| Port is used by another program | Close that program, or choose another port with `FOX_BRIDGE_PORT` |
| Uses a different key or an older version | Restart all Claude apps and use the same `FOX_BRIDGE_HOME` in each |
| The user blocked this site | Remove the site from the list in the popup if Claude should use it |
| Extension is too old | Install extension 0.5.3 or newer |
| Extension is too old to upload files (an upload says this, the status does not) | Install extension 0.6.0 or newer |

If Claude says that the server failed to start, look for "key file is empty or damaged" in the server log. Delete the key file and restart Claude to get a new key.

## Development

Run these in `server/`:

```bash
npm test               # server tests with a fake extension, Firefox is not needed
npm run test:firefox   # tests in a real Firefox, without a window
npm run lint           # check the extension with Mozilla's web-ext
npm run build          # pack the extension into web-ext-artifacts/
```

The server tests check the handshake, the key (including two copies that start at the same moment), the Origin check, the list of tools, which files can be uploaded, the hub and relay, what happens when the hub closes, a busy port, and a clean exit. They use a temporary folder and a free port, so they do not touch your real key.

The Firefox tests start Firefox with a new empty profile and a temporary copy of the extension. The real server, the real extension and a local web page work together. Only Claude is replaced by a test client. If Firefox is not in the usual place, set its path in the `FIREFOX` variable.

GitHub Actions runs the server tests on Linux and macOS, runs the Firefox tests on Linux and checks the extension on every push to `main` and on pull requests.

## License

[MIT](LICENSE)
