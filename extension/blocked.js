// The rule for blocked sites, in one place for background.js and content.js.
// A blocked site covers its subdomains: "bank.com" also blocks "my.bank.com".
function isBlocked(url, blockedSites) {
  let host;
  try { host = new URL(url).hostname.replace(/\.$/, ""); } catch { return false; } // "bank.com." is the same site
  return blockedSites.some((site) => host === site || host.endsWith("." + site));
}
