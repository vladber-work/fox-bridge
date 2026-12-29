# Fox Bridge

A Firefox extension (`extension/`) and a local MCP server (`server/`) that let Claude control Firefox. See README.md for the design.

## Commands

Run these in `server/`:

```bash
npm install            # install dependencies
npm test               # server tests, Firefox is not needed
npm run test:firefox   # the whole chain in a real Firefox without a window
npm run lint           # check the extension with web-ext
npm run build          # pack the extension into web-ext-artifacts/
npm start              # start the server by hand (Claude normally does this)
```

## Rules

* Never open, change or commit `.env`, session files, passwords or keys, including `~/.fox-bridge/token`. Take variable names from the code or `server/.env.example`.
* Read a script before running it. Do not run anything that costs money, sends messages, deletes data or changes real services. Use test data.
* Do not push or rewrite git history without the owner's confirmation.
* One plan item is one finished task: make the change, run the tests, make a separate commit. Then stop and wait for the owner.
* Do not invent metrics or results. README.md may only say what the code or data confirms.
* Keep it simple. Do not add libraries or abstractions without a clear benefit.
* Write code, comments, logs, commits and docs in English.

## Good to know

* stdout belongs to MCP. Server logs must go to stderr.
* Tests must set `FOX_BRIDGE_HOME` or `HOME` to a temporary folder, so they never touch the real key or Firefox settings. Tests of uploads must also set `FOX_BRIDGE_UPLOADS`.
* Firefox tests must use a copy of the extension with another id. The real id would pick up the real key and connect to the owner's server.
* Keep the version in `server/package.json` and `server/index.js` the same. A test checks it.
* Do not change the extension id. Firefox would treat it as a different extension.
* Changes in `extension/` need a new version and a new Mozilla signature.
