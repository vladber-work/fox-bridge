// The rule for blocked sites, in one place for background.js and content.js.
// A blocked site covers its subdomains: "bank.com" also blocks "my.bank.com".
// The address of the site can also be inside another one: "blob:https://bank.com/..." is a file
// that the site made, for example a PDF, and reader mode has "about:reader?url=...". Both can be
// inside "view-source:", so take off one after another.
function isBlocked(url, blockedSites) {
  let host;
  try {
    for (let outer; outer !== url;) {
      outer = url;
      url = url.replace(/^(blob|view-source):/i, "");
      if (/^about:reader\?/i.test(url)) url = new URL(url).searchParams.get("url");
    }
    host = new URL(url).hostname.replace(/\.$/, ""); // "bank.com." is the same site
  } catch { return false; }
  return blockedSites.some((site) => host === site || host.endsWith("." + site));
}
