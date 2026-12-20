<?php
declare(strict_types=1);

/**
 * Sternsinger API: one SQLite file, three calls.
 *
 *   GET  api/?do=whoami   role of the key that was sent
 *   GET  api/?do=state    everything the map needs
 *   POST api/?do=ops      {ops: [...]}  apply a batch, all or nothing
 *   GET  api/?do=export   state plus the full log (dashboard or admin)
 *
 * Routing goes through the query string on purpose: it works on Hostinger and
 * on `php -S` without a rewrite rule that could go missing in a deploy.
 *
 * Every op is a "set this to that", so replaying one is harmless. Phones queue
 * ops while offline and may send the same batch twice.
 *
 * Config and data live next to public_html, out of reach of HTTP and of the
 * deploy's rsync --delete.
 */

const MAX_BODY = 1024 * 1024;
const MAX_IDS = 10000;
const KEEP_SNAPSHOTS = 30;
const RANK = ['group' => 1, 'dashboard' => 2, 'admin' => 3];
const NEEDS = [
    'mark' => 'group', 'unmark' => 'group', 'note' => 'group', 'amount' => 'group',
    'assign' => 'admin', 'priority' => 'admin', 'inhabited' => 'admin', 'access' => 'admin',
    'group' => 'admin', 'border' => 'admin', 'line' => 'admin',
];

function send(array $data, int $status = 200): never
{
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    header('Cache-Control: no-store');
    echo json_encode($data, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    exit;
}

function fail(int $status, string $error, array $more = []): never
{
    send(['error' => $error] + $more, $status);
}

/** A rejected op. Caught per batch so the reply can say which one it was. */
final class Invalid extends Exception
{
    public function __construct(string $message, public int $status = 400)
    {
        parent::__construct($message);
    }
}

function config(): array
{
    static $config = null;
    if ($config !== null) return $config;
    $path = getenv('STERNSINGER_CONFIG');
    if ($path === false || $path === '') {
        for ($dir = __DIR__; basename($dir) !== 'public_html'; $dir = dirname($dir)) {
            if (dirname($dir) === $dir) fail(500, 'public_html not found');
        }
        $path = dirname($dir) . '/sternsinger-config.php';
    }
    if (!is_file($path)) fail(500, 'config missing');
    $config = require $path;
    $data = getenv('STERNSINGER_DATA');
    if ($data !== false && $data !== '') $config['data_dir'] = $data;
    return $config;
}

function role(): string
{
    $key = $_SERVER['HTTP_X_KEY'] ?? '';
    if ($key === '') fail(401, 'key missing');
    $hash = hash('sha256', $key);
    foreach (config()['keys'] as $role => $expected) {
        if (hash_equals($expected, $hash)) return $role;
    }
    fail(401, 'key unknown');
}

function db(): PDO
{
    static $db = null;
    if ($db !== null) return $db;
    $dir = config()['data_dir'];
    if (!is_dir($dir) && !mkdir($dir, 0700, true) && !is_dir($dir)) fail(500, 'data dir missing');
    $db = new PDO("sqlite:$dir/sternsinger.sqlite", null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
    $db->exec('PRAGMA busy_timeout = 5000');
    $hadGroups = $db->query("SELECT 1 FROM sqlite_master WHERE name = 'groups'")->fetchColumn();
    $db->exec(<<<'SQL'
        CREATE TABLE IF NOT EXISTS buildings (
            building_id TEXT PRIMARY KEY,
            group_id    TEXT,                        -- territory, NULL = nobody's
            is_priority INTEGER NOT NULL DEFAULT 0,  -- admin star, "easily forgotten"
            inhabited   INTEGER,                     -- NULL = decided by OSM type in the client
            note        TEXT,                        -- one shared note, admin and groups
            updated_at  TEXT NOT NULL
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS annotations (
            building_id  TEXT NOT NULL,
            group_id     TEXT NOT NULL,
            day          INTEGER NOT NULL,
            period       TEXT,
            color        TEXT,
            is_attention INTEGER NOT NULL DEFAULT 0,
            updated_at   TEXT NOT NULL,
            PRIMARY KEY (building_id, group_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS group_access (
            group_id         TEXT NOT NULL,
            granted_group_id TEXT NOT NULL,
            PRIMARY KEY (group_id, granted_group_id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS group_amounts (
            group_id     TEXT NOT NULL,
            day          INTEGER NOT NULL,
            period       TEXT NOT NULL,
            amount_cents INTEGER NOT NULL,
            notes        TEXT,
            updated_at   TEXT NOT NULL,
            PRIMARY KEY (group_id, day, period)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS log (
            nr        INTEGER PRIMARY KEY AUTOINCREMENT,
            at        TEXT NOT NULL,                 -- arrival here
            client_at TEXT,                          -- the device's clock when it happened
            role      TEXT NOT NULL,
            op        TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS saves (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            saved_at TEXT NOT NULL,
            used_at  TEXT NOT NULL,                  -- saved or last loaded
            name     TEXT,
            data     TEXT NOT NULL                   -- JSON, see division()
        );
        CREATE TABLE IF NOT EXISTS borders (
            piece TEXT PRIMARY KEY                   -- a piece of street from data/streets.json, marked as border
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS border_lines (
            id  TEXT PRIMARY KEY,                    -- a border drawn freely, where no street separates
            pts TEXT NOT NULL                        -- JSON [[lat, lng], ...]
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS groups (
            name  TEXT PRIMARY KEY,                  -- the key in every other table; never changes
            slot  INTEGER NOT NULL,                  -- place in the list; the client picks the colour by it
            label TEXT                               -- what people read; NULL = same as name
        ) WITHOUT ROWID;
        SQL);
    // Databases from before 18.12.2026 have a log without the device's time.
    if (!$db->query("SELECT 1 FROM pragma_table_info('log') WHERE name = 'client_at'")->fetchColumn()) {
        $db->exec('ALTER TABLE log ADD COLUMN client_at TEXT');
    }
    if ($hadGroups && !$db->query("SELECT 1 FROM pragma_table_info('groups') WHERE name = 'label'")->fetchColumn()) {
        $db->exec('ALTER TABLE groups ADD COLUMN label TEXT');
    }
    if (!$hadGroups) {
        // A new database starts with the groups of 2026; the admin page changes the list.
        $db->exec(<<<'SQL'
            INSERT OR IGNORE INTO groups (name, slot) VALUES
              ('Stadt', 0), ('Feldkirchner Au', 1), ('Neustadt I', 2), ('Neustadt II', 3),
              ('Bonau', 4), ('Westerberg', 5), ('Oberes Gereuth', 6), ('Unteres Gereuth', 7)
            SQL);
    }
    return $db;
}

/**
 * Before the first write of a day, copy the database aside. That file is the
 * state at the end of the day before: the point to go back to if a day goes
 * wrong. VACUUM INTO writes a consistent copy even while others read.
 * With a label the copy is made now, whatever the day: before a reset or a load.
 * @return string the file; the caller checks it exists where that matters
 */
function snapshot(string $label = ''): string
{
    $dir = config()['data_dir'] . '/backup';
    $file = "$dir/" . date('Y-m-d') . ($label === '' ? '' : date('-His-') . $label) . '.sqlite';
    if (is_file($file)) return $file;
    if (!is_dir($dir)) mkdir($dir, 0700, true);
    try {
        db()->exec('VACUUM INTO ' . db()->quote($file));
    } catch (PDOException) {
        return $file;   // a parallel request got there first
    }
    $old = glob("$dir/*.sqlite");
    sort($old);
    foreach (array_slice($old, 0, -KEEP_SNAPSHOTS) as $old_file) unlink($old_file);
    return $file;
}

/** UTC with milliseconds; the later analysis sorts and subtracts these. */
function now(): string
{
    return (new DateTimeImmutable('now', new DateTimeZone('UTC')))->format('Y-m-d\TH:i:s.v\Z');
}

// ──────────────────────────── validation ────────────────────────────

function text(array $op, string $field, int $max = 64): string
{
    $v = $op[$field] ?? null;
    if (!is_string($v) || $v === '' || mb_strlen($v) > $max) throw new Invalid("$field invalid");
    return $v;
}

function building(mixed $v): string
{
    if (!is_string($v) || !preg_match('/^w\d{1,15}$/', $v)) throw new Invalid('building id invalid');
    return $v;
}

function ids(array $op): array
{
    $ids = $op['ids'] ?? null;
    if (!is_array($ids) || !array_is_list($ids) || count($ids) > MAX_IDS) throw new Invalid('ids invalid');
    return array_map(building(...), $ids);
}

function flag(array $op, string $field): int
{
    if (!is_bool($op[$field] ?? null)) throw new Invalid("$field must be true or false");
    return (int) $op[$field];
}

function day(array $op): int
{
    $d = $op['day'] ?? null;
    if (!is_int($d) || $d < 1 || $d > 4) throw new Invalid('day invalid');
    return $d;
}

function period(array $op, bool $required): ?string
{
    $p = $op['period'] ?? null;
    if ($p === null && !$required) return null;
    if ($p !== 'morning' && $p !== 'afternoon') throw new Invalid('period invalid');
    return $p;
}

function optionalText(array $op, string $field, int $max): ?string
{
    $v = $op[$field] ?? null;
    if ($v === null) return null;
    if (!is_string($v) || mb_strlen($v) > $max) throw new Invalid("$field invalid");
    $v = trim($v);
    return $v === '' ? null : $v;
}

// ──────────────────────────── ops ────────────────────────────

/** Set one column on many building rows, creating the rows that are missing. */
function setOnBuildings(array $ids, string $column, mixed $value, string $now): void
{
    $stmt = db()->prepare(
        "INSERT INTO buildings (building_id, $column, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (building_id) DO UPDATE SET $column = excluded.$column, updated_at = excluded.updated_at"
    );
    foreach ($ids as $id) $stmt->execute([$id, $value, $now]);
}

function apply(array $op, string $now): void
{
    switch ($op['op']) {
        case 'assign':
            $group = ($op['group_id'] ?? null) === null ? null : text($op, 'group_id');
            setOnBuildings(ids($op), 'group_id', $group, $now);
            break;
        case 'priority':
            setOnBuildings(ids($op), 'is_priority', flag($op, 'value'), $now);
            break;
        case 'inhabited':
            $value = ($op['value'] ?? null) === null ? null : flag($op, 'value');
            setOnBuildings(ids($op), 'inhabited', $value, $now);
            break;
        case 'note':
            setOnBuildings([building($op['building_id'] ?? null)], 'note', optionalText($op, 'note', 2000), $now);
            break;
        case 'mark':
            $color = $op['color'] ?? null;
            if ($color !== null && (!is_string($color) || !preg_match('/^#[0-9a-f]{6}$/i', $color))) {
                throw new Invalid('color invalid');
            }
            db()->prepare(
                'INSERT INTO annotations (building_id, group_id, day, period, color, is_attention, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)
                 ON CONFLICT (building_id, group_id) DO UPDATE SET
                   day = excluded.day, period = excluded.period, color = excluded.color,
                   is_attention = excluded.is_attention, updated_at = excluded.updated_at'
            )->execute([
                building($op['building_id'] ?? null), text($op, 'group_id'), day($op), period($op, false),
                $color, flag($op, 'is_attention'), $now,
            ]);
            break;
        case 'unmark':
            db()->prepare('DELETE FROM annotations WHERE building_id = ? AND group_id = ?')
                ->execute([building($op['building_id'] ?? null), text($op, 'group_id')]);
            break;
        case 'access':
            $pair = [text($op, 'group_id'), text($op, 'granted_group_id')];
            $sql = flag($op, 'value')
                ? 'INSERT OR IGNORE INTO group_access (group_id, granted_group_id) VALUES (?, ?)'
                : 'DELETE FROM group_access WHERE group_id = ? AND granted_group_id = ?';
            db()->prepare($sql)->execute($pair);
            break;
        case 'amount':
            $cents = $op['amount_cents'] ?? null;
            if (!is_int($cents) || $cents < 0 || $cents > 100_000_000) throw new Invalid('amount_cents invalid');
            db()->prepare(
                'INSERT INTO group_amounts (group_id, day, period, amount_cents, notes, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT (group_id, day, period) DO UPDATE SET
                   amount_cents = excluded.amount_cents, notes = excluded.notes, updated_at = excluded.updated_at'
            )->execute([text($op, 'group_id'), day($op), period($op, true), $cents, optionalText($op, 'notes', 2000), $now]);
            break;
        case 'group':
            // slot null takes the group off the list. Its buildings, marks and amounts stay
            // as they are; the admin page frees the buildings in the same batch.
            $name = text($op, 'name');
            if ($name !== trim($name) || preg_match('/^·|\|/u', $name)) throw new Invalid('name invalid');
            $slot = $op['slot'] ?? null;
            if ($slot === null) {
                db()->prepare('DELETE FROM groups WHERE name = ?')->execute([$name]);
                break;
            }
            if (!is_int($slot) || $slot < 0 || $slot > 99) throw new Invalid('slot invalid');
            // Renaming changes the label only, so nothing that points at the group can go stale.
            $label = optionalText($op, 'label', 40);
            db()->prepare('INSERT INTO groups (name, slot, label) VALUES (?, ?, ?)
                           ON CONFLICT (name) DO UPDATE SET slot = excluded.slot, label = excluded.label')
                ->execute([$name, $slot, $label === $name ? null : $label]);
            break;
        case 'border':
            $pieces = $op['ids'] ?? null;
            if (!is_array($pieces) || !array_is_list($pieces) || count($pieces) > MAX_IDS) throw new Invalid('ids invalid');
            $stmt = db()->prepare(flag($op, 'value')
                ? 'INSERT OR IGNORE INTO borders (piece) VALUES (?)'
                : 'DELETE FROM borders WHERE piece = ?');
            foreach ($pieces as $piece) {
                if (!is_string($piece) || !preg_match('/^\d{1,15}\.\d{1,4}$/', $piece)) throw new Invalid('piece id invalid');
                $stmt->execute([$piece]);
            }
            break;
        case 'line':
            $id = $op['id'] ?? null;
            if (!is_string($id) || !preg_match('/^[a-z0-9]{6,36}$/', $id)) throw new Invalid('line id invalid');
            $pts = $op['pts'] ?? null;
            if ($pts === null) {
                db()->prepare('DELETE FROM border_lines WHERE id = ?')->execute([$id]);
                break;
            }
            if (!is_array($pts) || !array_is_list($pts) || count($pts) < 2 || count($pts) > 200) throw new Invalid('pts invalid');
            foreach ($pts as $p) {
                $ok = is_array($p) && array_is_list($p) && count($p) === 2
                    && (is_int($p[0]) || is_float($p[0])) && (is_int($p[1]) || is_float($p[1]))
                    && abs($p[0]) <= 90 && abs($p[1]) <= 180;
                if (!$ok) throw new Invalid('pts invalid');
            }
            db()->prepare('INSERT INTO border_lines (id, pts) VALUES (?, ?) ON CONFLICT (id) DO UPDATE SET pts = excluded.pts')
                ->execute([$id, json_encode($pts)]);
            break;
    }
}

function applyBatch(array $ops, string $role): void
{
    if (!array_is_list($ops) || count($ops) > 1000) fail(400, 'ops invalid');
    snapshot();
    $db = db();
    $db->exec('BEGIN IMMEDIATE');
    $now = now();
    $log = $db->prepare('INSERT INTO log (at, client_at, role, op) VALUES (?, ?, ?, ?)');
    foreach ($ops as $index => $op) {
        try {
            if (!is_array($op) || !isset(NEEDS[$op['op'] ?? ''])) throw new Invalid('op unknown');
            if (RANK[$role] < RANK[NEEDS[$op['op']]]) throw new Invalid('not allowed for this key', 403);
            // When it happened on the device: an op queued in a dead spot arrives later.
            $at = $op['at'] ?? null;
            if ($at !== null && (!is_string($at) || !preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/', $at))) {
                throw new Invalid('at invalid');
            }
            apply($op, $now);
        } catch (Invalid $e) {
            $db->exec('ROLLBACK');
            fail($e->status, $e->getMessage(), ['index' => $index]);
        }
        unset($op['cid'], $op['at']);   // the queue id means nothing here, the time has its own column
        $log->execute([$now, $at, $role, json_encode($op, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
    }
    // Rows that say nothing any more would only pad every state download.
    $db->exec('DELETE FROM buildings WHERE group_id IS NULL AND is_priority = 0 AND inhabited IS NULL AND note IS NULL');
    $db->exec('COMMIT');
}

function state(): array
{
    $db = db();
    $buildings = $db->query('SELECT building_id, group_id, is_priority, inhabited, note FROM buildings')->fetchAll();
    foreach ($buildings as &$b) {
        $b['is_priority'] = (bool) $b['is_priority'];
        $b['inhabited'] = $b['inhabited'] === null ? null : (bool) $b['inhabited'];
    }
    $annotations = $db->query('SELECT building_id, group_id, day, period, color, is_attention FROM annotations')->fetchAll();
    foreach ($annotations as &$a) $a['is_attention'] = (bool) $a['is_attention'];
    return [
        'groups' => array_map(
            fn($g) => ['name' => $g['name'], 'slot' => (int) $g['slot'], 'label' => $g['label'] ?? $g['name']],
            $db->query('SELECT name, slot, label FROM groups ORDER BY slot, name')->fetchAll()
        ),
        'buildings' => $buildings,
        'annotations' => $annotations,
        'access' => $db->query('SELECT group_id, granted_group_id FROM group_access')->fetchAll(),
        'amounts' => $db->query('SELECT group_id, day, period, amount_cents, notes FROM group_amounts')->fetchAll(),
        'borders' => $db->query('SELECT piece FROM borders')->fetchAll(PDO::FETCH_COLUMN),
        'lines' => array_map(
            fn($l) => ['id' => $l['id'], 'pts' => json_decode($l['pts'], true)],
            $db->query('SELECT id, pts FROM border_lines')->fetchAll()
        ),
    ];
}

// ──────────────────────────── saves and reset ────────────────────────────
// A save holds what the admin decides: groups, territories, inhabited, star,
// notes, access, borders. Marks and amounts are what the groups enter during the action;
// they are in no save, so loading one can never overwrite a visit.

function division(): array
{
    $s = state();
    return ['groups' => $s['groups'], 'buildings' => $s['buildings'], 'access' => $s['access'], 'borders' => $s['borders'], 'lines' => $s['lines']];
}

function logLine(string $role, array $what): void
{
    db()->prepare('INSERT INTO log (at, role, op) VALUES (?, ?, ?)')
        ->execute([now(), $role, json_encode($what, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
}

function saves(): array
{
    $notes = [];
    foreach (state()['buildings'] as $b) if ($b['note'] !== null) $notes[$b['building_id']] = $b['note'];
    $list = [];
    foreach (db()->query('SELECT id, saved_at, used_at, name, data FROM saves ORDER BY saved_at DESC') as $row) {
        $data = json_decode($row['data'], true);
        $saved = array_column($data['buildings'], 'note', 'building_id');
        // Notes written or changed since: loading this save would put the old text back.
        $lost = 0;
        foreach ($notes as $id => $note) if (($saved[$id] ?? null) !== $note) $lost++;
        $list[] = [
            'id' => (int) $row['id'], 'saved_at' => $row['saved_at'], 'used_at' => $row['used_at'], 'name' => $row['name'],
            'groups' => count($data['groups']),
            'assigned' => count(array_filter($data['buildings'], fn($b) => $b['group_id'] !== null)),
            'notes_lost' => $lost,
        ];
    }
    return $list;
}

function save(?string $name, string $role): void
{
    $now = now();
    db()->prepare('INSERT INTO saves (saved_at, used_at, name, data) VALUES (?, ?, ?, ?)')
        ->execute([$now, $now, $name, json_encode(division(), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
    logLine($role, ['op' => 'save', 'save' => (int) db()->lastInsertId(), 'name' => $name]);
}

function loadSave(int $id, string $role): void
{
    $db = db();
    $find = $db->prepare('SELECT name, data FROM saves WHERE id = ?');
    $find->execute([$id]);
    $row = $find->fetchAll()[0] ?? null;   // fetchAll: an open cursor would block VACUUM INTO
    if (!$row) fail(404, 'save not found');
    if (!is_file(snapshot('vor-laden'))) fail(500, 'backup failed, nothing changed');
    $data = json_decode($row['data'], true);
    $now = now();
    $db->exec('BEGIN IMMEDIATE');
    $db->exec('DELETE FROM groups');
    $db->exec('DELETE FROM buildings');
    $db->exec('DELETE FROM group_access');
    $db->exec('DELETE FROM borders');
    $db->exec('DELETE FROM border_lines');
    $group = $db->prepare('INSERT INTO groups (name, slot, label) VALUES (?, ?, ?)');
    foreach ($data['groups'] as $g) {
        $label = $g['label'] ?? $g['name'];
        $group->execute([$g['name'], $g['slot'], $label === $g['name'] ? null : $label]);
    }
    $building = $db->prepare('INSERT INTO buildings (building_id, group_id, is_priority, inhabited, note, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
    foreach ($data['buildings'] as $b) {
        $building->execute([$b['building_id'], $b['group_id'], (int) $b['is_priority'], $b['inhabited'] === null ? null : (int) $b['inhabited'], $b['note'], $now]);
    }
    $access = $db->prepare('INSERT INTO group_access (group_id, granted_group_id) VALUES (?, ?)');
    foreach ($data['access'] as $a) $access->execute([$a['group_id'], $a['granted_group_id']]);
    $border = $db->prepare('INSERT INTO borders (piece) VALUES (?)');
    foreach ($data['borders'] ?? [] as $piece) $border->execute([$piece]);   // ?? []: a save from before borders existed
    $line = $db->prepare('INSERT INTO border_lines (id, pts) VALUES (?, ?)');
    foreach ($data['lines'] ?? [] as $l) $line->execute([$l['id'], json_encode($l['pts'])]);
    $db->prepare('UPDATE saves SET used_at = ? WHERE id = ?')->execute([$now, $id]);
    logLine($role, ['op' => 'load', 'save' => $id, 'name' => $row['name']]);
    $db->exec('COMMIT');
}

/** 'marks': what the groups entered. 'all': the division too. The list of groups stays. */
function resetData(string $scope, string $role): void
{
    if ($scope !== 'marks' && $scope !== 'all') fail(400, 'scope invalid');
    if (!is_file(snapshot('vor-reset'))) fail(500, 'backup failed, nothing changed');
    $db = db();
    $db->exec('BEGIN IMMEDIATE');
    $db->exec('DELETE FROM annotations');
    $db->exec('DELETE FROM group_amounts');
    if ($scope === 'all') {
        $db->exec('DELETE FROM buildings');
        $db->exec('DELETE FROM group_access');
        $db->exec('DELETE FROM borders');
        $db->exec('DELETE FROM border_lines');
    }
    logLine($role, ['op' => 'reset', 'scope' => $scope]);
    $db->exec('COMMIT');
}

function body(): array
{
    $raw = file_get_contents('php://input', false, null, 0, MAX_BODY + 1);
    if (strlen($raw) > MAX_BODY) fail(413, 'body too large');
    $body = json_decode($raw, true);
    if (!is_array($body)) fail(400, 'body must be JSON');
    return $body;
}

// ──────────────────────────── routes ────────────────────────────

$role = role();
$do = $_GET['do'] ?? '';
$method = $_SERVER['REQUEST_METHOD'];

if ($do === 'whoami' && $method === 'GET') send(['role' => $role]);

if ($do === 'state' && $method === 'GET') {
    ob_start('ob_gzhandler');
    send(state());
}

if ($do === 'ops' && $method === 'POST') {
    $body = body();
    if (!is_array($body['ops'] ?? null)) fail(400, 'body must be {ops: [...]}');
    applyBatch($body['ops'], $role);
    send(['ok' => true]);
}

if ($do === 'export' && $method === 'GET') {
    if (RANK[$role] < RANK['dashboard']) fail(403, 'not allowed for this key');
    ob_start('ob_gzhandler');
    send(state() + ['log' => db()->query('SELECT nr, at, client_at, role, op FROM log ORDER BY nr')->fetchAll()]);
}

if (in_array($do, ['saves', 'save', 'load', 'unsave', 'reset'], true)) {
    if ($role !== 'admin') fail(403, 'not allowed for this key');
    if ($do === 'saves' && $method === 'GET') send(['saves' => saves()]);
    if ($method !== 'POST') fail(404, 'unknown call');
    $body = body();
    try {
        if ($do === 'save') save(optionalText($body, 'name', 60), $role);
        if ($do === 'load') loadSave((int) ($body['id'] ?? 0), $role);
        if ($do === 'unsave') db()->prepare('DELETE FROM saves WHERE id = ?')->execute([(int) ($body['id'] ?? 0)]);
        if ($do === 'reset') resetData((string) ($body['scope'] ?? ''), $role);
    } catch (Invalid $e) {
        fail($e->status, $e->getMessage());
    }
    send(['saves' => saves()]);
}

fail(404, 'unknown call');
