// js/saves.js — the admin's dialog for saves, load and reset.
//
// A save is the division (groups, territories, inhabited, star, notes,
// access), not the groups' marks or the amounts. Load and reset replace the
// state for every device, so each asks first and offers the safe way out.

import { adminCall, drain, syncStatus, fetchExport } from "./store.js";
import { downloadJson } from "./ui.js";

const dialog = document.getElementById("saves-dialog");
// Not a toast: that would sit dimmed behind the dialog's backdrop.
const say = (msg) => { document.getElementById("saves-status").textContent = msg; };
const when = (iso) => new Date(iso).toLocaleString("de-DE", { dateStyle: "medium", timeStyle: "short" });
const title = (s) => (s.name ? `„${s.name}“ vom ${when(s.saved_at)}` : `Stand vom ${when(s.saved_at)}`);

function render(saves) {
  const latest = saves.reduce((a, s) => (!a || s.used_at > a.used_at ? s : a), null);
  document.getElementById("saves-empty").hidden = saves.length > 0;
  document.getElementById("saves-list").replaceChildren(...saves.map(s => {
    const li = document.createElement("li");
    li.innerHTML = `<div class="save-text"><strong></strong><span class="save-name"></span><span class="save-meta"></span></div>
      <button type="button" class="load">Laden</button><button type="button" class="drop" title="Stand löschen">Löschen</button>`;
    li.querySelector("strong").textContent = when(s.saved_at);
    li.querySelector(".save-name").textContent = s.name ?? "";
    li.querySelector(".save-meta").textContent =
      `${s.groups} Gruppen, ${s.assigned.toLocaleString("de-DE")} Gebäude zugeteilt` + (s === latest ? " · zuletzt verwendet" : "");
    li.querySelector(".load").addEventListener("click", () => askLoad(s));
    li.querySelector(".drop").addEventListener("click", () => ask({
      text: `${title(s)} löschen? Das lässt sich nicht zurückholen.`,
      plain: ["Löschen", () => call("unsave", { id: s.id })],
    }));
    return li;
  }));
}

/** Talk to the server, show the new list; false if it did not work. */
async function call(name, body) {
  try {
    render((await adminCall(name, body)).saves);
    return true;
  } catch (e) {
    say("Hat nicht geklappt: " + e.message);
    return false;
  }
}

/**
 * The confirm step. `safe` is the recommended way (secures first), `plain`
 * does it without. Each is [label, action].
 */
function ask({ text, safe, plain }) {
  document.getElementById("confirm-text").textContent = text;
  const wire = (id, choice) => {
    const b = document.getElementById(id);
    b.hidden = !choice;
    if (!choice) return;
    b.textContent = choice[0];
    b.onclick = async () => {
      dialog.dataset.step = "busy";
      await choice[1]();
      dialog.dataset.step = "list";
    };
  };
  wire("confirm-safe", safe);
  wire("confirm-plain", plain);
  dialog.dataset.step = "confirm";
}

/** Load and reset must not race with changes still waiting on this device. */
async function nothingWaiting() {
  await drain();
  if (!syncStatus().pending) return true;
  say("Erst müssen alle Änderungen gesendet sein");
  return false;
}

function askLoad(s) {
  const lost = s.notes_lost
    ? ` Achtung: ${s.notes_lost === 1 ? "Eine Notiz ist" : s.notes_lost + " Notizen sind"} seit diesem Stand dazugekommen oder geändert worden und ${s.notes_lost === 1 ? "ginge" : "gingen"} dabei verloren.`
    : "";
  const load = async () => {
    if (await nothingWaiting() && await call("load", { id: s.id })) location.reload();
  };
  ask({
    text: `${title(s)} laden? Er ersetzt Gruppen, Einteilung, bewohnt, Stern, Notizen und Zugriffe, auf allen Geräten. Markierungen und Beträge bleiben stehen.${lost}`,
    safe: ["Jetzigen Stand speichern, dann laden", async () => {
      if (await nothingWaiting() && await call("save", { name: "Vor dem Laden" })) await load();
    }],
    plain: ["Nur laden", load],
  });
}

function askReset(scope) {
  const all = scope === "all";
  const reset = async () => {
    if (await nothingWaiting() && await call("reset", { scope })) location.reload();
  };
  ask({
    text: (all
      ? "Alles leeren? Einteilung, bewohnt, Stern, Notizen, Zugriffe, Markierungen und Beträge werden gelöscht, auf allen Geräten. Die Liste der Gruppen bleibt."
      : "Markierungen und Beträge leeren? Was die Gruppen eingetragen haben, wird gelöscht, auf allen Geräten. Die Einteilung bleibt.")
      + " Markierungen und Beträge stecken in keinem Speicherstand, nur in der Backup-Datei.",
    safe: [all ? "Backup-Datei laden und Stand speichern, dann leeren" : "Backup-Datei laden, dann leeren", async () => {
      if (!await nothingWaiting()) return;
      try {
        downloadJson(await fetchExport());
      } catch (e) {
        say("Backup fehlgeschlagen, nichts gelöscht: " + e.message);
        return;
      }
      if (all && !await call("save", { name: "Vor dem Zurücksetzen" })) return;
      await reset();
    }],
    plain: ["Ohne Sichern leeren", reset],
  });
}

export function setupSaves() {
  document.getElementById("saves-btn").addEventListener("click", async () => {
    dialog.dataset.step = "list";
    say("");
    dialog.showModal();
    await call("saves");
  });
  document.getElementById("saves-close").addEventListener("click", () => dialog.close());
  document.getElementById("confirm-cancel").addEventListener("click", () => { dialog.dataset.step = "list"; });
  document.getElementById("save-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("save-name");
    if (!await nothingWaiting()) return;
    if (await call("save", { name: name.value })) {
      name.value = "";
      say("Stand gespeichert");
    }
  });
  dialog.querySelectorAll("[data-reset]").forEach(b => b.addEventListener("click", () => askReset(b.dataset.reset)));
}
