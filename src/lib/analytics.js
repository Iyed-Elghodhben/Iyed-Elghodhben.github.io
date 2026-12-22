export const AGENT_ENDPOINT = "https://iyed-career-agent.iyed-elghodhben.workers.dev";

export function track(event) {
  fetch(`${AGENT_ENDPOINT}/track`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event }),
  }).catch(() => {});
}

// Fires once per browser tab (sessionStorage survives reloads/navigation within the tab but
// not a fresh tab/incognito window), so a visitor clicking around the site doesn't trigger a
// notification per page interaction — the worker also dedupes by IP as a backstop.
const VISIT_FLAG = "portfolio-visit-notified";

export function notifyVisit() {
  if (sessionStorage.getItem(VISIT_FLAG)) return;
  sessionStorage.setItem(VISIT_FLAG, "1");

  fetch(`${AGENT_ENDPOINT}/visit`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      referrer: document.referrer,
      path: location.pathname,
    }),
  }).catch(() => {});
}

// Asks the browser for the visitor's real GPS position as soon as the site opens. The browser
// shows its own "Allow location?" prompt — if the visitor allows it we get a precise pin (works
// even behind a VPN/WARP, since GPS comes from the device, not the IP); if they block or ignore
// it we stay silent and the IP-based visit notification already covers the fallback.
const GEO_FLAG = "portfolio-geo-sent";

export function shareLocation() {
  if (!navigator.geolocation) return;
  if (sessionStorage.getItem(GEO_FLAG)) return;

  navigator.geolocation.getCurrentPosition(
    (pos) => {
      sessionStorage.setItem(GEO_FLAG, "1");
      const { latitude, longitude, accuracy } = pos.coords;
      fetch(`${AGENT_ENDPOINT}/geo`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ latitude, longitude, accuracy, path: location.pathname }),
      }).catch(() => {});
    },
    () => {}, // denied or ignored → stay silent, the IP visit notification is the fallback
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 },
  );
}
