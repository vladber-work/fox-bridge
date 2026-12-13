// Fox Bridge popup: shows the connection state and edits the settings.

const $ = (id) => document.getElementById(id);

const LABELS = {
  off: ["Turned off", "bad"],
  "no-key": ["Paste the key below", "bad"],
  connecting: ["Waiting for the Fox Bridge program...", ""],
  connected: ["Connected", "connected"],
  "bad-key": ["Wrong key, or another program uses this port", "bad"],
};

function showStatus(state) {
  const [text, cls] = LABELS[state] || [state, ""];
  $("status").textContent = text;
  $("status").className = cls;
}

async function init() {
  const s = await browser.storage.local.get({ enabled: true, token: "", port: 17320, blockedSites: [] });
  $("token").value = s.token;
  $("port").value = s.port;
  $("enabled").checked = s.enabled;
  $("blocked").value = s.blockedSites.join("\n");
  const { state, managed } = await browser.runtime.sendMessage({ type: "getStatus" });
  showStatus(state);
  if (managed) {
    // The key and port come from the Fox Bridge program, nothing to paste.
    $("token").value = "";
    $("token").placeholder = "Set automatically";
    $("token").disabled = true;
    $("port").disabled = true;
  }
}

// Turns "https://www.Bank.com/login" into "bank.com". Throws if it is not an address.
function siteOf(line) {
  const { hostname } = new URL(line.includes("://") ? line : "https://" + line);
  return hostname.replace(/^www\./, "").replace(/\.$/, "");
}

$("save").addEventListener("click", async () => {
  const blockedSites = [];
  for (const line of $("blocked").value.split("\n").map((s) => s.trim()).filter(Boolean)) {
    try {
      blockedSites.push(siteOf(line));
    } catch {
      $("status").textContent = `Not saved. This is not a site: ${line}`;
      $("status").className = "bad";
      return;
    }
  }
  $("blocked").value = blockedSites.join("\n");
  await browser.storage.local.set({
    token: $("token").value.trim(),
    port: Number($("port").value) || 17320,
    enabled: $("enabled").checked,
    blockedSites,
  });
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "status") showStatus(msg.state);
});

init();
