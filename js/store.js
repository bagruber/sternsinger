// js/store.js — the data: holds it, changes it, keeps it in step with the server.
//
// Every change is an op ("set this to that"). commit(op) applies it to the
// local state at once and writes it to a queue in localStorage before any
// network is involved; the queue is sent in order whenever there is a
// connection. A phone that loses signal, reloads or gets locked therefore
// keeps what was entered. Ops are safe to send twice.

/**
 * What the admin knows about a building. No entry = nothing set.
 * @typedef {Object} BuildingFacts
 * @property {string|null} group_id     territory it belongs to
 * @property {boolean} is_priority      admin star: easily forgotten
 * @property {boolean|null} inhabited   null = decided by the OSM building type
 * @property {string|null} note         one shared note, written by admin or groups
 */

/**
 * A group's paint on a building.
 * @typedef {Object} Annotation
 * @property {string} building_id
 * @property {string} group_id
 * @property {1|2|3|4} day
 * @property {"morning"|"afternoon"|null} period
 * @property {string|null} color        hex day colour, null = only the "!" is set
 * @property {boolean} is_attention     the group's "!"
 */

/**
 * @typedef {{op:"assign", ids:string[], group_id:string|null}
 *   | {op:"priority", ids:string[], value:boolean}
 *   | {op:"inhabited", ids:string[], value:boolean|null}
 *   | {op:"note", building_id:string, note:string|null}
 *   | ({op:"mark"} & Annotation)
 *   | {op:"unmark", building_id:string, group_id:string}
 *   | {op:"access", group_id:string, granted_group_id:string, value:boolean}
 *   | {op:"amount", group_id:string, day:number, period:string, amount_cents:number, notes:string|null}
 *   | {op:"group", name:string, slot:number|null, label?:string}
 *   | {op:"border", ids:string[], value:boolean}
 *   | {op:"line", id:string, pts:[number, number][]|null}
 * } Op
 */

const API = "./api/";
const CACHE = "stateCache";
const MAX_BATCH_CHARS = 400_000;

export const state = {
  /** @type {{name:string, slot:number, label:string}[]} in list order. `name` is the key
   *  everywhere and never changes, `label` is what people read. slot null in an op = not on the list */
  groups: [],
  /** @type {Map<string, BuildingFacts>} */
  buildings: new Map(),
  /** @type {Map<string, Annotation>} keyed by annKey() */
  annotations: new Map(),
  /** @type {Set<string>} "group|granted" */
  access: new Set(),
  /** @type {Map<string, {amount_cents:number, notes:string|null}>} keyed by amountKey() */
  amounts: new Map(),
  /** @type {Set<string>} pieces of street marked as territory border, ids from data/streets.json */
  borders: new Set(),
  /** @type {Map<string, [number, number][]>} borders drawn freely, [lat, lng] corners by id. pts null in an op = gone */
  lines: new Map(),
};

export const annKey = (buildingId, groupId) => `${buildingId}|${groupId}`;
export const amountKey = (groupId, day, period) => `${groupId}|${day}|${period}`;

const NO_FACTS = Object.freeze({ group_id: null, is_priority: false, inhabited: null, note: null });
/** @returns {BuildingFacts} */
export const facts = (id) => state.buildings.get(id) ?? NO_FACTS;

// ─── Key ─────────────────────────────────────────────────────────────────────
// Each page has its own queue: territory ops queued in the admin must never be
// sent under the group key from another tab.
let key = "";
let scope = "group";

export function useKey(k, queueScope) {
  key = k;
  scope = queueScope;
}

/** @returns {Promise<"group"|"dashboard"|"admin"|null>} null = key not accepted */
export async function roleOf(k) {
  const res = await fetch(`${API}?do=whoami`, { headers: { "X-Key": k } });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).role;
}

// ─── Applying ops locally (mirror of apply() in api/index.php) ───────────────
function setFact(ids, field, value) {
  for (const id of ids) {
    const next = { ...facts(id), [field]: value };
    const empty = next.group_id === null && !next.is_priority && next.inhabited === null && next.note === null;
    if (empty) state.buildings.delete(id);
    else state.buildings.set(id, next);
  }
}

/** @param {Op} op */
function apply(op) {
  switch (op.op) {
    case "assign":    setFact(op.ids, "group_id", op.group_id); break;
    case "priority":  setFact(op.ids, "is_priority", op.value); break;
    case "inhabited": setFact(op.ids, "inhabited", op.value); break;
    case "note":      setFact([op.building_id], "note", op.note?.trim() || null); break;
    case "mark": {
      const { op: _, cid: __, at: ___, ...ann } = op;
      state.annotations.set(annKey(op.building_id, op.group_id), ann);
      break;
    }
    case "unmark": state.annotations.delete(annKey(op.building_id, op.group_id)); break;
    case "access": {
      const k = `${op.group_id}|${op.granted_group_id}`;
      if (op.value) state.access.add(k); else state.access.delete(k);
      break;
    }
    case "amount":
      state.amounts.set(amountKey(op.group_id, op.day, op.period), { amount_cents: op.amount_cents, notes: op.notes });
      break;
    case "group":
      state.groups = state.groups.filter(g => g.name !== op.name);
      if (op.slot !== null) state.groups.push({ name: op.name, slot: op.slot, label: op.label?.trim() || op.name });
      state.groups.sort((a, b) => a.slot - b.slot || a.name.localeCompare(b.name));
      break;
    case "border":
      for (const id of op.ids) if (op.value) state.borders.add(id); else state.borders.delete(id);
      break;
    case "line":
      if (op.pts) state.lines.set(op.id, op.pts); else state.lines.delete(op.id);
      break;
  }
}

// ─── Queue ───────────────────────────────────────────────────────────────────
function read(name) {
  try { return JSON.parse(localStorage.getItem(`${name}:${scope}`) || "[]"); }
  catch { return []; }
}
function write(name, list) {
  const value = JSON.stringify(list);
  try {
    localStorage.setItem(`${name}:${scope}`, value);
  } catch {
    // Storage full: the cached state is the one thing here that can be fetched again.
    localStorage.removeItem(CACHE);
    localStorage.setItem(`${name}:${scope}`, value);
  }
}

let sync = "ok";   // ok | offline | key
const listeners = new Set();

/** Called with the sync status whenever queue or connection change. */
export function onSync(cb) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
/** @returns {{pending:number, rejected:number, state:"ok"|"offline"|"key"}} */
export function syncStatus() {
  return { pending: read("queue").length, rejected: read("rejected").length, state: sync };
}
function announce(next = sync) {
  sync = next;
  const status = syncStatus();
  for (const cb of listeners) cb(status);
}

/**
 * The ops that put back what `op` is about to overwrite. Ids are grouped by
 * their old value, so undoing a stroke over three territories takes three ops.
 * @param {Op} op @returns {Op[]}
 */
function inverse(op) {
  const FIELD = { assign: ["group_id", "group_id"], priority: ["is_priority", "value"], inhabited: ["inhabited", "value"] };
  switch (op.op) {
    case "assign": case "priority": case "inhabited": {
      const [fact, param] = FIELD[op.op];
      const byOld = new Map();
      for (const id of op.ids) {
        const old = facts(id)[fact];
        if (!byOld.has(old)) byOld.set(old, []);
        byOld.get(old).push(id);
      }
      return [...byOld].map(([old, ids]) => ({ op: op.op, ids, [param]: old }));
    }
    case "note":
      return [{ op: "note", building_id: op.building_id, note: facts(op.building_id).note }];
    case "mark": case "unmark": {
      const old = state.annotations.get(annKey(op.building_id, op.group_id));
      return [old ? { op: "mark", ...old } : { op: "unmark", building_id: op.building_id, group_id: op.group_id }];
    }
    case "access":
      return [{ ...op, value: state.access.has(`${op.group_id}|${op.granted_group_id}`) }];
    case "amount": {
      const old = state.amounts.get(amountKey(op.group_id, op.day, op.period));
      return [{ ...op, amount_cents: old?.amount_cents ?? 0, notes: old?.notes ?? null }];
    }
    case "group": {
      const old = state.groups.find(g => g.name === op.name);
      return [old ? { op: "group", ...old } : { op: "group", name: op.name, slot: null }];
    }
    case "border": {
      const was = (value) => ({ op: "border", ids: op.ids.filter(id => state.borders.has(id) === value), value });
      return [was(true), was(false)].filter(o => o.ids.length);
    }
    case "line":
      return [{ op: "line", id: op.id, pts: state.lines.get(op.id) ?? null }];
  }
}

/**
 * Change the data. Returns the ops that undo the change: keep them and pass
 * them back to commit() to take it back.
 * Throws only if the device's storage refuses the write; then nothing was
 * changed and the caller should say so.
 * @param {...Op} ops @returns {Op[]}
 */
export function commit(...ops) {
  // `at` is this device's clock: an op queued in a dead spot reaches the server later.
  const at = new Date().toISOString();
  const queued = ops.map(op => ({ ...op, cid: crypto.randomUUID(), at }));
  write("queue", [...read("queue"), ...queued]);
  const undo = [];
  for (const op of ops) {
    undo.unshift(...inverse(op));
    apply(op);
  }
  announce();
  clearTimeout(drainTimer);
  drainTimer = setTimeout(drain, 300);   // one request per stroke, not per building
  return undo;
}
let drainTimer;

// load() and drain() take turns. Otherwise a state fetched while a batch is
// on its way could come back without it, after the batch has left the queue.
let turn = Promise.resolve();
const inTurn = (fn) => (turn = turn.then(fn, fn));

function nextBatch() {
  const batch = [];
  let chars = 0;
  for (const op of read("queue")) {
    chars += JSON.stringify(op).length;
    if (batch.length && chars > MAX_BATCH_CHARS) break;
    batch.push(op);
  }
  return batch;
}

/** Send what is waiting. Safe to call any time. */
export function drain() {
  return inTurn(async () => {
    for (let batch = nextBatch(); batch.length; batch = nextBatch()) {
      let res;
      try {
        res = await fetch(`${API}?do=ops`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Key": key },
          body: JSON.stringify({ ops: batch }),
        });
      } catch {
        return announce("offline");
      }
      if (res.status === 401) return announce("key");
      let done = batch;
      if (res.status === 400 || res.status === 403) {
        // The server refused one op and applied none. Park that one where the
        // user can see it and let the rest through.
        const { index = 0, error } = await res.json().catch(() => ({}));
        done = [batch[index]];
        write("rejected", [...read("rejected"), { ...batch[index], error }]);
      } else if (!res.ok) {
        return announce("offline");
      }
      const sent = new Set(done.map(op => op.cid));
      write("queue", read("queue").filter(op => !sent.has(op.cid)));
      announce("ok");
    }
  });
}

// ─── Loading ─────────────────────────────────────────────────────────────────
function fill(rows) {
  // ?? []: a state cached before groups were stored; label: one cached before they could be renamed
  state.groups = (rows.groups ?? []).map(g => ({ ...g, label: g.label ?? g.name }));
  state.buildings = new Map(rows.buildings.map(({ building_id, ...f }) => [building_id, f]));
  state.annotations = new Map(rows.annotations.map(a => [annKey(a.building_id, a.group_id), a]));
  state.access = new Set(rows.access.map(a => `${a.group_id}|${a.granted_group_id}`));
  state.amounts = new Map(rows.amounts.map(({ group_id, day, period, ...v }) => [amountKey(group_id, day, period), v]));
  state.borders = new Set(rows.borders ?? []);
  state.lines = new Map((rows.lines ?? []).map(l => [l.id, l.pts]));
}

/**
 * Fetch the state. Without a connection the last state this device saw is
 * used instead, and `from` says so. Throws if there is neither, or if the key
 * is not accepted (error.status === 401).
 * @returns {Promise<{from:"server"|"cache", at:number}>}
 */
export function load() {
  return inTurn(async () => {
    let rows, source;
    try {
      const res = await fetch(`${API}?do=state`, { headers: { "X-Key": key } });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      rows = await res.json();
      source = { from: "server", at: Date.now() };
      try { localStorage.setItem(CACHE, JSON.stringify({ at: source.at, rows })); } catch {}
    } catch (e) {
      if (e.status === 401) throw e;
      const cached = JSON.parse(localStorage.getItem(CACHE) || "null");
      if (!cached) throw e;
      rows = cached.rows;
      source = { from: "cache", at: cached.at };
      sync = "offline";
    }
    fill(rows);
    // What is still waiting to go out is part of the truth on this device.
    read("queue").forEach(apply);
    announce();
    return source;
  }).then(source => { drain(); return source; });
}

/**
 * Saves, load and reset (admin key). These act on the server at once and are
 * never queued: a reset that fires an hour later would be a disaster.
 * @param {"saves"|"save"|"load"|"unsave"|"reset"} call  @param {object} [body] POST when given
 */
export async function adminCall(call, body) {
  const res = await fetch(`${API}?do=${call}`, body
    ? { method: "POST", headers: { "Content-Type": "application/json", "X-Key": key }, body: JSON.stringify(body) }
    : { headers: { "X-Key": key } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

/** Everything including the log, for a backup file. Dashboard or admin key. */
export async function fetchExport() {
  const res = await fetch(`${API}?do=export`, { headers: { "X-Key": key } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

window.addEventListener("online", () => { announce("ok"); drain(); });
window.addEventListener("offline", () => announce("offline"));
// Safety net for missed "online" events and flaky connections.
setInterval(() => { if (read("queue").length) drain(); }, 30_000);
