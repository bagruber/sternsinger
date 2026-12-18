// js/ui.js — small things every page shows.

let toastTimer;
export function showToast(msg) {
  const t = document.getElementById("toast");
  t.textContent = msg;
  t.classList.add("visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("visible"), 2500);
}

/** Hand `data` to the browser as a download named sternsinger-<date>-<time>.json. */
export function downloadJson(data) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(data)], { type: "application/json" }));
  a.download = `sternsinger-${new Date().toISOString().slice(0, 16).replace(/[T:]/g, "-")}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
}

/**
 * Ask for a key until the server accepts it for one of `roles`.
 * Uses the gate markup (#auth-gate, #auth-form, #auth-input, #auth-error).
 * @param {string|null} stored  a key from an earlier visit, tried silently first
 * @param {(role: string|null) => boolean} accept
 * @param {(key: string) => Promise<string|null>} roleOf
 * @returns {Promise<string>} the accepted key
 */
export async function askForKey(stored, accept, roleOf) {
  const gate = document.getElementById("auth-gate");
  if (stored && accept(await roleOf(stored).catch(() => null))) {
    gate.classList.add("hidden");
    return stored;
  }
  gate.classList.remove("hidden");
  const input = document.getElementById("auth-input");
  const err = document.getElementById("auth-error");
  input.focus();
  return new Promise(resolve => {
    document.getElementById("auth-form").addEventListener("submit", async (e) => {
      e.preventDefault();
      const key = input.value.trim();
      let role;
      try {
        role = await roleOf(key);
      } catch {
        err.textContent = "Keine Verbindung zum Server.";
        err.classList.remove("hidden");
        return;
      }
      if (!accept(role)) {
        err.textContent = "Dieser Schlüssel passt hier nicht.";
        err.classList.remove("hidden");
        input.select();
        return;
      }
      gate.classList.add("hidden");
      resolve(key);
    });
  });
}
