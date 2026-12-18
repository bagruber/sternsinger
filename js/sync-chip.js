// js/sync-chip.js — says whether what was entered has reached the server.
//
// Hidden while everything is saved (unless `always` is set, for pages with
// room to say so). Tap to try sending again.

import { onSync, syncStatus, drain } from "./store.js";

const plural = (n) => `${n} Änderung${n === 1 ? "" : "en"}`;

export function setupSyncChip(elementId, { always = false } = {}) {
  const el = document.getElementById(elementId);
  if (!el) return;

  function render({ pending, rejected, state }) {
    const offline = state === "offline" || !navigator.onLine;
    let kind = "ok", text = "Alles gespeichert";
    if (state === "key") {
      kind = "error"; text = "Schlüssel abgelehnt, bitte neu öffnen";
    } else if (rejected) {
      kind = "error"; text = `${plural(rejected)} vom Server abgelehnt`;
    } else if (offline) {
      kind = "offline"; text = pending ? `Offline, ${plural(pending)} ${pending === 1 ? "wartet" : "warten"}` : "Offline";
    } else if (pending) {
      kind = "syncing"; text = `${plural(pending)} ${pending === 1 ? "wird" : "werden"} gesendet`;
    }
    el.dataset.state = kind;
    el.textContent = text;
    el.classList.toggle("hidden", kind === "ok" && !always);
  }

  el.addEventListener("click", drain);
  onSync(render);
  window.addEventListener("offline", () => render(syncStatus()));
  render(syncStatus());
}
