// Runs the real api/index.php under `php -S` against a throwaway data folder.
//   node --test test/
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8124;
const URL_ = `http://127.0.0.1:${PORT}/api/`;
const data = fs.mkdtempSync(path.join(os.tmpdir(), "sternsinger-test-"));
let server;

before(async () => {
  server = spawn("php", ["-S", `127.0.0.1:${PORT}`, "-t", REPO], {
    env: { ...process.env, STERNSINGER_CONFIG: path.join(REPO, "dev/config.php"), STERNSINGER_DATA: data },
    stdio: "ignore",
  });
  for (let i = 0; i < 50; i++) {
    try { await fetch(URL_); return; } catch { await new Promise(r => setTimeout(r, 100)); }
  }
  throw new Error("php -S did not start");
});

after(() => {
  server.kill();
  fs.rmSync(data, { recursive: true, force: true });
});

const get = (call, key) => fetch(`${URL_}?do=${call}`, { headers: key ? { "X-Key": key } : {} });
const ops = (list, key) => fetch(`${URL_}?do=ops`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Key": key },
  body: JSON.stringify({ ops: list }),
});
const state = async (key = "gruppe-dev") => (await get("state", key)).json();
const mark = (id, more = {}) => ({
  op: "mark", building_id: id, group_id: "Stadt", day: 1, period: "morning",
  color: "#e74c3c", is_attention: false, ...more,
});

test("without a key, or with a wrong one, nothing is readable", async () => {
  assert.equal((await get("state")).status, 401);
  assert.equal((await get("state", "geraten")).status, 401);
  assert.equal((await ops([mark("w1")], "geraten")).status, 401);
});

test("each key reports its role", async () => {
  assert.deepEqual(await (await get("whoami", "gruppe-dev")).json(), { role: "group" });
  assert.deepEqual(await (await get("whoami", "dashboard-dev")).json(), { role: "dashboard" });
  assert.deepEqual(await (await get("whoami", "admin-dev")).json(), { role: "admin" });
});

test("a group marks a building, changes it and takes it back", async () => {
  assert.equal((await ops([mark("w10")], "gruppe-dev")).status, 200);
  assert.deepEqual((await state()).annotations, [
    { building_id: "w10", group_id: "Stadt", day: 1, period: "morning", color: "#e74c3c", is_attention: false },
  ]);

  await ops([mark("w10", { day: 2, color: null, is_attention: true })], "gruppe-dev");
  const [a] = (await state()).annotations;
  assert.equal(a.day, 2);
  assert.equal(a.color, null);
  assert.equal(a.is_attention, true);

  await ops([{ op: "unmark", building_id: "w10", group_id: "Stadt" }], "gruppe-dev");
  assert.deepEqual((await state()).annotations, []);
});

test("sending the same batch twice changes nothing", async () => {
  const batch = [mark("w20"), mark("w21")];
  await ops(batch, "gruppe-dev");
  await ops(batch, "gruppe-dev");
  assert.equal((await state()).annotations.length, 2);
  await ops([
    { op: "unmark", building_id: "w20", group_id: "Stadt" },
    { op: "unmark", building_id: "w21", group_id: "Stadt" },
  ], "gruppe-dev");
});

test("territories, star and inhabited need the admin key", async () => {
  for (const op of [
    { op: "assign", ids: ["w30"], group_id: "Stadt" },
    { op: "priority", ids: ["w30"], value: true },
    { op: "inhabited", ids: ["w30"], value: false },
    { op: "access", group_id: "Stadt", granted_group_id: "Bonau", value: true },
  ]) {
    assert.equal((await ops([op], "gruppe-dev")).status, 403, op.op);
    assert.equal((await ops([op], "dashboard-dev")).status, 403, op.op);
  }
  assert.deepEqual((await state()).buildings, []);
});

test("a batch is all or nothing, and the reply names the bad op", async () => {
  const res = await ops([mark("w40"), { op: "assign", ids: ["w40"], group_id: "Stadt" }], "gruppe-dev");
  assert.equal(res.status, 403);
  assert.equal((await res.json()).index, 1);
  assert.deepEqual((await state()).annotations, []);

  const bad = await ops([mark("w41"), mark("w42", { day: 7 }), mark("w43")], "gruppe-dev");
  assert.equal(bad.status, 400);
  assert.deepEqual(await bad.json(), { error: "day invalid", index: 1 });
  assert.deepEqual((await state()).annotations, []);
});

test("malformed ops are rejected", async () => {
  for (const op of [
    { op: "drop-everything" },
    mark("12345"),
    mark("w1; DROP TABLE log"),
    mark("w1", { color: "red" }),
    mark("w1", { period: "night" }),
    mark("w1", { is_attention: "yes" }),
    { op: "assign", ids: "w1", group_id: "Stadt" },
    { op: "assign", ids: ["w1"], group_id: "" },
    { op: "note", building_id: "w1", note: "x".repeat(2001) },
    { op: "amount", group_id: "Stadt", day: 1, period: "morning", amount_cents: -5 },
    { op: "amount", group_id: "Stadt", day: 1, period: null, amount_cents: 5 },
  ]) {
    assert.equal((await ops([op], "admin-dev")).status, 400, JSON.stringify(op));
  }
});

test("the admin assigns in bulk, stars, excludes and takes it all back", async () => {
  await ops([
    { op: "assign", ids: ["w50", "w51", "w52"], group_id: "Bonau" },
    { op: "priority", ids: ["w51"], value: true },
    { op: "inhabited", ids: ["w52"], value: false },
  ], "admin-dev");
  const byId = Object.fromEntries((await state()).buildings.map(b => [b.building_id, b]));
  assert.deepEqual(byId.w50, { building_id: "w50", group_id: "Bonau", is_priority: false, inhabited: null, note: null });
  assert.equal(byId.w51.is_priority, true);
  assert.equal(byId.w52.inhabited, false);

  // Reassigning keeps star and inhabited.
  await ops([{ op: "assign", ids: ["w51", "w52"], group_id: "Stadt" }], "admin-dev");
  const again = Object.fromEntries((await state()).buildings.map(b => [b.building_id, b]));
  assert.equal(again.w51.group_id, "Stadt");
  assert.equal(again.w51.is_priority, true);
  assert.equal(again.w52.inhabited, false);

  // Back to nothing: the rows disappear instead of lingering empty.
  await ops([
    { op: "assign", ids: ["w50", "w51", "w52"], group_id: null },
    { op: "priority", ids: ["w51"], value: false },
    { op: "inhabited", ids: ["w52"], value: null },
  ], "admin-dev");
  assert.deepEqual((await state()).buildings, []);
});

test("inhabited can be forced on as well as off", async () => {
  await ops([{ op: "inhabited", ids: ["w60"], value: true }], "admin-dev");
  assert.equal((await state()).buildings[0].inhabited, true);
  await ops([{ op: "inhabited", ids: ["w60"], value: null }], "admin-dev");
});

test("the note is shared: a group writes it, the admin reads and clears it", async () => {
  await ops([{ op: "note", building_id: "w70", note: "  Spendenquittung, Fam. Huber  " }], "gruppe-dev");
  assert.equal((await state("admin-dev")).buildings[0].note, "Spendenquittung, Fam. Huber");
  await ops([{ op: "note", building_id: "w70", note: "" }], "admin-dev");
  assert.deepEqual((await state()).buildings, []);
});

test("access between groups switches on and off", async () => {
  const on = { op: "access", group_id: "Stadt", granted_group_id: "Bonau", value: true };
  await ops([on, on], "admin-dev");
  assert.deepEqual((await state()).access, [{ group_id: "Stadt", granted_group_id: "Bonau" }]);
  await ops([{ ...on, value: false }], "admin-dev");
  assert.deepEqual((await state()).access, []);
});

test("amounts are kept per group, day and period", async () => {
  const amount = { op: "amount", group_id: "Stadt", day: 1, period: "morning", amount_cents: 12350, notes: null };
  await ops([amount], "gruppe-dev");
  await ops([{ ...amount, amount_cents: 15000, notes: "nachgezählt" }], "dashboard-dev");
  assert.deepEqual((await state()).amounts, [
    { group_id: "Stadt", day: 1, period: "morning", amount_cents: 15000, notes: "nachgezählt" },
  ]);
});

test("every applied op is in the log, rejected ones are not", async () => {
  assert.equal((await get("export", "gruppe-dev")).status, 403);
  const { log } = await (await get("export", "dashboard-dev")).json();
  const logged = log.map(l => JSON.parse(l.op));
  assert.ok(logged.some(o => o.op === "note" && o.note?.includes("Huber")));
  assert.ok(logged.some(o => o.op === "assign" && o.ids.length === 3));
  assert.ok(!logged.some(o => o.day === 7));
  assert.ok(log.every(l => ["group", "dashboard", "admin"].includes(l.role)));
});

test("the first write of a day leaves a snapshot behind", () => {
  const files = fs.readdirSync(path.join(data, "backup"));
  assert.equal(files.length, 1);
  assert.match(files[0], /^\d{4}-\d{2}-\d{2}\.sqlite$/);
});

const post = (call, body, key = "admin-dev") => fetch(`${URL_}?do=${call}`, {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Key": key },
  body: JSON.stringify(body),
});

test("the list of groups starts with eight and only the admin changes it", async () => {
  assert.deepEqual((await state()).groups.map(g => g.name),
    ["Stadt", "Feldkirchner Au", "Neustadt I", "Neustadt II", "Bonau", "Westerberg", "Oberes Gereuth", "Unteres Gereuth"]);
  assert.equal((await ops([{ op: "group", name: "Thalbach", slot: 8 }], "gruppe-dev")).status, 403);
  assert.equal((await ops([{ op: "group", name: "Thalbach", slot: 8 }], "admin-dev")).status, 200);
  assert.deepEqual((await state()).groups.at(-1), { name: "Thalbach", slot: 8, label: "Thalbach" });
  assert.equal((await ops([{ op: "group", name: "Bonau", slot: null }], "admin-dev")).status, 200);
  assert.equal((await state()).groups.some(g => g.name === "Bonau"), false);
  // a new group takes the freed place
  assert.equal((await ops([{ op: "group", name: "Bonau Süd", slot: 4 }, { op: "group", name: "Thalbach", slot: null }], "admin-dev")).status, 200);
  assert.deepEqual((await state()).groups[4], { name: "Bonau Süd", slot: 4, label: "Bonau Süd" });
  for (const bad of [{ name: "" }, { name: "a|b", slot: 1 }, { name: "·x", slot: 1 }, { name: " x", slot: 1 }, { name: "x", slot: -1 }, { name: "x", slot: "1" }]) {
    assert.equal((await ops([{ op: "group", ...bad }], "admin-dev")).status, 400, JSON.stringify(bad));
  }
});

test("renaming a group changes its label and nothing that points at it", async () => {
  await ops([{ op: "assign", ids: ["w350"], group_id: "Westerberg" }], "admin-dev");
  await ops([mark("w350", { group_id: "Westerberg" })], "gruppe-dev");
  const rename = { op: "group", name: "Westerberg", slot: 5, label: "West" };
  assert.equal((await ops([rename], "gruppe-dev")).status, 403);
  assert.equal((await ops([rename], "admin-dev")).status, 200);
  let s = await state();
  assert.deepEqual(s.groups.find(g => g.name === "Westerberg"), { name: "Westerberg", slot: 5, label: "West" });
  assert.equal(s.buildings.find(b => b.building_id === "w350").group_id, "Westerberg");
  assert.ok(s.annotations.some(a => a.building_id === "w350" && a.group_id === "Westerberg"));
  // back to the first name: stored as "same as name"
  assert.equal((await ops([{ op: "group", name: "Westerberg", slot: 5, label: "Westerberg" }], "admin-dev")).status, 200);
  s = await state();
  assert.equal(s.groups.find(g => g.name === "Westerberg").label, "Westerberg");
  assert.equal((await ops([{ op: "group", name: "Westerberg", slot: 5, label: "x".repeat(41) }], "admin-dev")).status, 400);
  await ops([{ op: "unmark", building_id: "w350", group_id: "Westerberg" }, ], "gruppe-dev");
  await ops([{ op: "assign", ids: ["w350"], group_id: null }], "admin-dev");
});

test("the log keeps the device's time next to the arrival time", async () => {
  const at = "2027-01-03T09:15:42.123Z";
  assert.equal((await ops([{ ...mark("w300"), at, cid: "x" }], "gruppe-dev")).status, 200);
  assert.equal((await ops([{ ...mark("w301"), at: "gestern" }], "gruppe-dev")).status, 400);
  const { log } = await (await get("export", "admin-dev")).json();
  const line = log.at(-1);
  assert.equal(line.client_at, at);
  assert.match(line.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  assert.deepEqual(JSON.parse(line.op), mark("w300"));   // neither cid nor at inside
});

test("a save holds the division, loading it leaves marks and amounts alone", async () => {
  assert.equal((await get("saves", "dashboard-dev")).status, 403);
  assert.equal((await post("reset", { scope: "all" }, "dashboard-dev")).status, 403);

  await ops([
    { op: "assign", ids: ["w400", "w401"], group_id: "Stadt" },
    { op: "note", building_id: "w400", note: "alt" },
    { op: "access", group_id: "Stadt", granted_group_id: "Westerberg", value: true },
  ], "admin-dev");
  const before = await state();
  let { saves } = await (await post("save", { name: "Variante A" })).json();
  assert.equal(saves.length, 1);
  assert.equal(saves[0].name, "Variante A");
  assert.equal(saves[0].notes_lost, 0);
  const id = saves[0].id;

  // the division moves on, a group marks a house and writes a note
  await ops([
    { op: "assign", ids: ["w400"], group_id: "Westerberg" },
    { op: "group", name: "Neu", slot: 9 },
    { op: "access", group_id: "Stadt", granted_group_id: "Westerberg", value: false },
  ], "admin-dev");
  await ops([mark("w401"), { op: "note", building_id: "w401", note: "Spendenquittung" }, { op: "note", building_id: "w400", note: "neu" }], "gruppe-dev");
  ({ saves } = await (await get("saves", "admin-dev")).json());
  assert.equal(saves[0].notes_lost, 2);

  assert.equal((await post("load", { id: 999 })).status, 404);
  assert.equal((await post("load", { id })).status, 200);
  const after = await state();
  assert.deepEqual(after.groups, before.groups);
  assert.deepEqual(after.buildings, before.buildings);
  assert.deepEqual(after.access, before.access);
  assert.ok(after.annotations.some(a => a.building_id === "w401"), "the mark made after the save is still there");
  assert.ok(fs.readdirSync(path.join(data, "backup")).some(f => f.endsWith("-vor-laden.sqlite")));

  ({ saves } = await (await post("unsave", { id })).json());
  assert.deepEqual(saves, []);
});

test("reset empties the marks, or everything but the list of groups", async () => {
  await ops([{ op: "amount", group_id: "Stadt", day: 1, period: "morning", amount_cents: 500, notes: null }], "gruppe-dev");
  assert.equal((await post("reset", { scope: "bisschen" })).status, 400);
  assert.equal((await post("reset", { scope: "marks" })).status, 200);
  let s = await state();
  assert.deepEqual([s.annotations, s.amounts], [[], []]);
  assert.ok(s.buildings.length > 0);

  assert.equal((await post("reset", { scope: "all" })).status, 200);
  s = await state();
  assert.deepEqual([s.buildings, s.access], [[], []]);
  assert.ok(s.groups.length > 0);
  assert.ok(fs.readdirSync(path.join(data, "backup")).some(f => f.endsWith("-vor-reset.sqlite")));
  const { log } = await (await get("export", "admin-dev")).json();
  assert.deepEqual(JSON.parse(log.at(-1).op), { op: "reset", scope: "all" });
});

test("borders are lists of street pieces, only the admin draws them, saves carry them", async () => {
  assert.equal((await ops([{ op: "border", ids: ["4711.0"], value: true }], "gruppe-dev")).status, 403);
  assert.equal((await ops([{ op: "border", ids: ["w4711"], value: true }], "admin-dev")).status, 400);
  await ops([{ op: "border", ids: ["4711.0", "4711.1", "4712.3"], value: true }], "admin-dev");
  await ops([{ op: "border", ids: ["4711.1", "4711.1"], value: true }], "admin-dev");   // twice is once
  await ops([{ op: "border", ids: ["4712.3", "9.9"], value: false }], "admin-dev");
  assert.deepEqual((await state()).borders.sort(), ["4711.0", "4711.1"]);

  const { saves } = await (await post("save", { name: "Mit Grenze" })).json();
  await ops([{ op: "border", ids: ["4711.0"], value: false }, { op: "border", ids: ["5.5"], value: true }], "admin-dev");
  await post("load", { id: saves[0].id });
  assert.deepEqual((await state()).borders.sort(), ["4711.0", "4711.1"]);
  await post("unsave", { id: saves[0].id });
  await post("reset", { scope: "marks" });
  assert.equal((await state()).borders.length, 2);
  await post("reset", { scope: "all" });
  assert.deepEqual((await state()).borders, []);
});

test("a border can be drawn freely: corners by id, replaced and removed as a whole", async () => {
  const a = [[48.47, 11.93], [48.471, 11.931]];
  assert.equal((await ops([{ op: "line", id: "abc123def456", pts: a }], "gruppe-dev")).status, 403);
  assert.equal((await ops([{ op: "line", id: "abc123def456", pts: [[48.47, 11.93]] }], "admin-dev")).status, 400);
  assert.equal((await ops([{ op: "line", id: "abc123def456", pts: [[48.47, "x"], [1, 2]] }], "admin-dev")).status, 400);
  assert.equal((await ops([{ op: "line", id: "NO", pts: a }], "admin-dev")).status, 400);
  await ops([{ op: "line", id: "abc123def456", pts: a }, { op: "line", id: "ffff00001111", pts: [[48.5, 11.9], [48.5, 11.91], [48.51, 11.91]] }], "admin-dev");
  assert.deepEqual((await state()).lines.find(l => l.id === "abc123def456").pts, a);

  const { saves } = await (await post("save", { name: "Mit freier Linie" })).json();
  await ops([{ op: "line", id: "abc123def456", pts: null }], "admin-dev");
  assert.deepEqual((await state()).lines.map(l => l.id), ["ffff00001111"]);
  await post("load", { id: saves[0].id });
  assert.equal((await state()).lines.length, 2);
  await post("unsave", { id: saves[0].id });
  await post("reset", { scope: "all" });
  assert.deepEqual((await state()).lines, []);
});
