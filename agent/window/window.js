// The pairing window. It runs inside the native menu bar or tray program
// (WKWebView on macOS, WebView2 on Windows), which forwards /api/ to the
// personal Agent service; on macOS it also answers /native/ itself.
"use strict";

const $ = (id) => document.getElementById(id);
const mac = window.webkit?.messageHandlers?.agent;
const native = mac ?? window.chrome?.webview;

async function request(path, method = "GET") {
  const response = await fetch(path, { method });
  const body = await response.json();
  if (!response.ok) throw new Error(body.error || `请求失败（${response.status}）`);
  return body;
}

let expires = 0;
let ticking;
let renewing;

function showOffline(reason) {
  $("state").className = "dot down";
  $("version").textContent = "";
  $("offline-reason").textContent = reason;
  $("offline").hidden = false;
  $("online").hidden = true;
}

function countdown() {
  const left = expires - Date.now();
  if (left <= 0) {
    renew();
    return;
  }
  const seconds = Math.ceil(left / 1000);
  $("countdown").textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} 后失效`;
}

function renew() {
  renewing ??= request("/api/pairing", "POST")
    .then((offer) => {
      $("pairing-error").hidden = true;
      $("qr").innerHTML = offer.qrSvg;
      $("code").textContent = offer.code;
      $("code").title = offer.code;
      $("fingerprint").textContent = offer.fingerprint;
      $("tailscale").textContent =
        "name" in offer.host
          ? `Tailscale：${offer.host.name}`
          : `${offer.host.missing}，配对时需要手动填地址`;
      $("tailscale").className = "name" in offer.host ? "row quiet" : "row warning";
      expires = Date.parse(offer.expiresAt);
      clearInterval(ticking);
      ticking = setInterval(countdown, 1000);
      countdown();
    })
    .catch((error) => {
      expires = 0;
      clearInterval(ticking);
      $("qr").innerHTML = "";
      $("code").textContent = "";
      $("countdown").textContent = "";
      $("pairing-error").textContent = error.message;
      $("pairing-error").hidden = false;
    })
    .finally(() => {
      renewing = undefined;
    });
  return renewing;
}

/** Only macOS asks the user to allow computer use for each app. */
async function permissions() {
  if (!mac) return;
  const granted = await request("/native/permissions");
  $("permissions").hidden = false;
  for (const row of document.querySelectorAll("[data-permission]")) {
    const ok = granted[row.dataset.permission] === true;
    row.querySelector(".permission-state").textContent = ok ? "已允许" : "未允许";
    row.querySelector(".permission-state").className = `permission-state ${ok ? "quiet" : "warning"}`;
    row.querySelector("button").hidden = ok;
  }
}

async function refresh() {
  let status;
  try {
    status = await request("/api/status");
  } catch (error) {
    showOffline(error.message);
    return;
  }
  $("state").className = "dot ok";
  $("version").textContent = status.version;
  $("offline").hidden = true;
  $("online").hidden = false;
  await Promise.all([renew(), permissions()]);
}

// The native program calls these when the popover opens and closes.
window.agentShown = refresh;
window.agentHidden = () => clearInterval(ticking);

$("retry").addEventListener("click", refresh);
$("renew").addEventListener("click", renew);
$("copy").addEventListener("click", () => {
  native?.postMessage({ action: "copy", text: $("code").textContent });
  $("copy").textContent = "已复制";
  setTimeout(() => ($("copy").textContent = "复制"), 1500);
});
for (const row of document.querySelectorAll("[data-permission]"))
  row.querySelector("button").addEventListener("click", () => {
    native?.postMessage({ action: "openSettings", pane: row.dataset.permission });
  });

refresh();
