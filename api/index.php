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
            nr   INTEGER PRIMARY KEY AUTOINCREMENT,
            at   TEXT NOT NULL,
            role TEXT NOT NULL,
            op   TEXT NOT NULL
        );
        SQL);
    return $db;
}

/**
 * Before the first write of a day, copy the database aside. That file is the
 * state at the end of the day before: the point to go back to if a day goes
 * wrong. VACUUM INTO writes a consistent copy even while others read.
 */
function snapshot(): void
{
    $dir = config()['data_dir'] . '/backup';
    $today = "$dir/" . date('Y-m-d') . '.sqlite';
    if (is_file($today)) return;
    if (!is_dir($dir)) mkdir($dir, 0700, true);
    try {
        db()->exec('VACUUM INTO ' . db()->quote($today));
    } catch (PDOException) {
        return;   // a parallel request got there first
    }
    $old = glob("$dir/*.sqlite");
    sort($old);
    foreach (array_slice($old, 0, -KEEP_SNAPSHOTS) as $file) unlink($file);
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
    }
}

function applyBatch(array $ops, string $role): void
{
    if (!array_is_list($ops) || count($ops) > 1000) fail(400, 'ops invalid');
    snapshot();
    $db = db();
    $db->exec('BEGIN IMMEDIATE');
    $now = gmdate('Y-m-d\TH:i:s\Z');
    $log = $db->prepare('INSERT INTO log (at, role, op) VALUES (?, ?, ?)');
    foreach ($ops as $index => $op) {
        try {
            if (!is_array($op) || !isset(NEEDS[$op['op'] ?? ''])) throw new Invalid('op unknown');
            if (RANK[$role] < RANK[NEEDS[$op['op']]]) throw new Invalid('not allowed for this key', 403);
            apply($op, $now);
        } catch (Invalid $e) {
            $db->exec('ROLLBACK');
            fail($e->status, $e->getMessage(), ['index' => $index]);
        }
        unset($op['cid']);   // the client's queue id means nothing here
        $log->execute([$now, $role, json_encode($op, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]);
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
        'buildings' => $buildings,
        'annotations' => $annotations,
        'access' => $db->query('SELECT group_id, granted_group_id FROM group_access')->fetchAll(),
        'amounts' => $db->query('SELECT group_id, day, period, amount_cents, notes FROM group_amounts')->fetchAll(),
    ];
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
    $raw = file_get_contents('php://input', false, null, 0, MAX_BODY + 1);
    if (strlen($raw) > MAX_BODY) fail(413, 'body too large');
    $body = json_decode($raw, true);
    if (!is_array($body) || !is_array($body['ops'] ?? null)) fail(400, 'body must be {ops: [...]}');
    applyBatch($body['ops'], $role);
    send(['ok' => true]);
}

if ($do === 'export' && $method === 'GET') {
    if (RANK[$role] < RANK['dashboard']) fail(403, 'not allowed for this key');
    ob_start('ob_gzhandler');
    send(state() + ['log' => db()->query('SELECT nr, at, role, op FROM log ORDER BY nr')->fetchAll()]);
}

fail(404, 'unknown call');
