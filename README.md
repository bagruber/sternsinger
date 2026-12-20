# Sternsinger

Karte für die Sternsinger-Aktion in Moosburg: Jede Gruppe sieht ihr Gebiet,
malt die besuchten Häuser an und trägt ein, was sie gesammelt hat.

Drei Seiten, drei Schlüssel:

| Seite | Wer | Was |
|---|---|---|
| `index.html` | die Gruppen, am Handy | Häuser anmalen, „!“ setzen, Notiz zum Haus, Betrag je Halbtag |
| `admin.html` | wer einteilt, am Desktop | Gruppen anlegen, umbenennen und löschen, Gebiete zuweisen und wieder freiradieren, Häuser als nicht bewohnt ausnehmen, Stern, Notiz, Freigaben zwischen Gruppen, Speicherstände, Zurücksetzen |
| `dashboard.html` | das Orga-Team | Fortschritt, Gelder, Notizen, Sicherung herunterladen |

Die Gruppen bekommen einen Link, an dessen Ende `#k=<Schlüssel>` steht. Das
Handy merkt ihn sich, danach reicht die nackte Adresse. Der Teil hinter `#`
geht nie an den Server und landet in keinem Log.

## Aufbau

Kein Build, kein Framework: HTML, CSS und ES-Module, wie sie im Repo liegen.

```
index.html, admin.html, dashboard.html
css/
assets/          Schrift (Atkinson Hyperlegible Next, liegt bei statt von Google zu kommen) und die Zeichnung vom Ministranten
js/
  store.js       die Daten: halten, ändern, mit dem Server abgleichen
  buildings.js   Gebäude-Umrisse und was als „nicht bewohnt“ startet
  groups.js      Gebietsfarben, Tagesfarben, Halbtage (die Gruppen selbst sind Daten)
  saves.js       Dialog für Speicherstände und Zurücksetzen im Admin
  brush.js       Pinsel für Finger und Maus
  streets.js     Straßennetz, Wegsuche und die Grenzlinie entlang der Straßen
  sharepic.js    Bild vom Halbtag oder Tag für den Gruppen-Chat
  overview.js    Übersicht für Gruppen: eigener Stand und alle Gruppen, nur zum Ansehen
  map-util.js    nur zeichnen, was im Bild ist; Treffer unter dem Pinsel
  app.js, admin.js, dashboard.js   je eine Seite
api/index.php    die ganze API, eine Datei
data/buildings.geojson   7.026 Gebäude aus OpenStreetMap
test/            Tests gegen die echte API
dev/config.php   Schlüssel für lokal
```

## Daten

Eine SQLite-Datei auf dem Server, neben `public_html`, also per HTTP nicht
erreichbar.

Jede Änderung ist eine Op: „setze das auf jenes“. Der Client wendet sie sofort
lokal an und schreibt sie in eine Warteschlange im `localStorage`, bevor
irgendein Netz im Spiel ist. Gesendet wird, sobald es Verbindung gibt. Ein
Handy im Funkloch, ein Reload oder ein gesperrter Bildschirm verlieren deshalb
nichts. Ops darf man doppelt senden, sie setzen nur.

Was der Server zusätzlich tut:

- **Verlauf.** Jede angewandte Op steht mit Rolle und zwei Zeiten in der
  Tabelle `log`: `client_at` ist die Uhr des Geräts in dem Moment, in dem
  jemand getippt hat, `at` die Ankunft am Server. Beide in UTC mit
  Millisekunden. Im Funkloch liegen sie auseinander; für Auswertungen zählt
  `client_at`. Aus dem Verlauf lässt sich jeder frühere Stand nachbauen.
- **Tagesstand.** Vor dem ersten Schreiben eines Tages legt er eine Kopie der
  Datenbank nach `sternsinger-daten/backup/JJJJ-MM-TT.sqlite`, die letzten 30
  bleiben liegen.
- **Sicherung von Hand.** Der Knopf mit dem Pfeil im Dashboard lädt alles samt
  Verlauf als JSON herunter. Während der Aktion abends einmal drücken.

## Gruppen

Die Gruppen sind Daten und werden im Admin gepflegt. Jede hat einen Schlüssel
(`name`, der erste Name, den sie hatte) und eine Beschriftung (`label`).
Umbenennen ändert nur die Beschriftung: Gebäude, Markierungen, Beträge und
das Protokoll zeigen weiter auf den Schlüssel. Wer das Protokoll auswertet,
liest die Beschriftung aus `groups` im Export dazu.

## Speicherstände und Zurücksetzen

Im Admin unter „Stände“. Ein Speicherstand hält fest, was der Admin
entscheidet: Gruppen, Einteilung, bewohnt, Stern, Notizen, Freigaben. Was die
Gruppen unterwegs markieren und die Beträge stecken in keinem Stand. Laden
ersetzt die Einteilung für alle Geräte und kann deshalb keinen Besuch
überschreiben. Notizen, die seit dem Speichern dazukamen, gingen dabei
verloren; der Dialog zählt sie vorher.

Zurücksetzen gibt es in zwei Stufen: nur Markierungen und Beträge, oder
alles bis auf die Liste der Gruppen. Vor jedem Laden und Zurücksetzen legt der
Server eine vollständige Kopie nach `backup/JJJJ-MM-TT-HHMMSS-vor-laden.sqlite`
bzw. `…-vor-reset.sqlite`. Zurückspielen geht nur von Hand per SSH.

Lehnt der Server eine Op ab, bleibt sie auf dem Gerät liegen und die
Sync-Anzeige sagt es. Nichts wird still verworfen.

### Nicht bewohnt

Garagen, Schuppen, Carports, Trafohäuschen und Ähnliches sowie `industrial`,
`manufacture` und `warehouse` starten als nicht bewohnt (Liste in
`js/buildings.js`, rund 1.230 Gebäude). Der Pinsel der Gruppen überspringt
sie, und sie zählen beim Fortschritt nicht mit. Im Admin lässt sich jedes
Gebäude in beide Richtungen umstellen.

## Lokal

Braucht `php` (mit `pdo_sqlite`) und `node` im PATH, sonst nichts.

```bash
STERNSINGER_CONFIG="$PWD/dev/config.php" php -S 127.0.0.1:8080
node --test
```

Der Pfad zur Config muss absolut sein: `php -S` führt die API aus ihrem
eigenen Ordner aus.

Dann <http://127.0.0.1:8080/#k=gruppe-dev>. Die Schlüssel für lokal sind
`gruppe-dev`, `dashboard-dev` und `admin-dev`, die Daten liegen in `dev/daten/`.

## Deploy

Jeder Push auf `main` läuft durch `.github/workflows/deploy.yml`: Tests, dann
`rsync` per SSH auf eine eigene Hostinger-Seite mit temporärer Adresse. Von
Hand gestartet ist es zuerst ein Probelauf, der nur auflistet.

Secrets (Settings → Secrets and variables → Actions):

| | |
|---|---|
| `SSH_HOST`, `SSH_PORT`, `SSH_USER` | aus hPanel, SSH Access |
| `DEPLOY_PATH` | `/home/<user>/domains/<adresse>.hostingersite.com/public_html` |
| `DEPLOY_SSH_KEY` | privater Teil des Schlüsselpaars `sternsinger-deploy`, öffentlicher Teil in hPanel |
| `KEY_GROUP`, `KEY_DASHBOARD`, `KEY_ADMIN` | Zugangsschlüssel im Klartext, der Deploy hasht sie |

Die Adresse der Seite steht bewusst nur im Secret: Dieses Repo ist öffentlich.

**Schlüssel wechseln:** das Secret überschreiben, dann den Deploy von Hand
starten. Handys mit dem alten Gruppen-Schlüssel fragen beim nächsten Öffnen
nach dem neuen; was auf ihnen noch wartet, bleibt liegen und geht danach raus.

## Gebäudedaten neu ziehen

```bash
node scripts/fetch-buildings.mjs
```

Holt alle Gebäude im Stadtgebiet aus OpenStreetMap. **Nicht zwischen
Einteilung und Aktion**: Zuweisungen hängen an den OSM-IDs, und was in OSM
inzwischen neu gezeichnet wurde, verlöre sein Gebiet.

Ein kleines Stück gehört zum Sternsingergebiet, liegt aber in der Gemeinde
Wang: Wittibsmühle, Normstahlstraße und die ersten Häuser der Mauerner
Straße. Dafür gibt es eine Sonderregel:

```bash
node scripts/add-wang-pocket.mjs
```

Das Skript hängt nur an, was fehlt, und fasst vorhandene Einträge nicht an.
Es ist deshalb auch nach der Einteilung unbedenklich. Nach einem
`fetch-buildings.mjs` muss es erneut laufen.
