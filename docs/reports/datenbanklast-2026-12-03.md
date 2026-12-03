# Datenbanklast und API-CPU im Codex Orchestrator

**Untersuchung vom 3. Dezember 2026 · Produktionshost `docker01.uggs.io` · Quellcode, MySQL und isolierte Skalierungsprobe**

Alle neun ursprünglichen Befunde und der zusätzlich beauftragte Index für Konferenzverweise sind umgesetzt. Auf `docker01.uggs.io` läuft `6b3c114d0`. MySQL bearbeitete im letzten rund dreiminütigen Produktionsfenster 1,50 gegenüber 27,16 Anweisungen pro Sekunde vor dem ersten Rollout. Die API benötigte 7,2 gegenüber 25,7 % eines Kerns. Die Bereinigung alter interner Quittungen sank im Vergleich mit nahezu gleicher Datenmenge von 157 auf 9 DELETEs. In zehn Minuten mit 200 ruhenden Communicatoren und fünf geöffneten Dashboard-Tabs fiel kein Anwendungs-SQL an. Im aktiven Test auf `01a98fbbd` stellten 200 gleichzeitig sendende Agenten jede Nachricht im ersten Versuch zu. Die vollständige Runde dauerte 73,11 Sekunden.

## Umsetzung und Abnahme am 3. Dezember 2026

Die Bestandsaufnahme weiter unten beschreibt den jeweiligen Messstand vor der Umsetzung. Der unmittelbar vor dem ersten Rollout eingesetzte Stand war `d9ba4e728`. Die folgenden Ergebnisse beziehen sich auf die neuen Pfade. Die API hat weiterhin genau einen schreibenden Owner. Der Communicator liefert den aktuellen Verbindungszustand und die Beobachtungen eines Hosts. Die globale Entscheidung über Zustellung, Autorisierung, Verbrauch, Löschung und Wiederholung trifft der Owner.

| Befund | Ausgelieferte Änderung | Nachweis und Grenze |
|---|---|---|
| 1 · Scope-Historie | Der Owner lädt eine begrenzte Seite offener Lieferungen und einen historischen Zeitanker pro Raum. Historie, Cursor und Antworten auf ältere Ereignisse lesen über den Raum- und Sequenzindex. | Mit 99.999, 100.000, 100.001 und 1.000.000 zugestellten Ereignissen wurden beim Start jeweils **0** historische Ereigniszeilen geladen. Bei zusätzlich 100.001 offenen alten Lieferungen startete der Owner und arbeitete in Seiten von 500 weiter. Die gespeicherten IDs und Raumsequenzen bleiben gültig. |
| 2 · Quota-Worker | Die Warteschlange führt Schlüssel pro Sitzung. Engine-, Konto-, Bindungs- und Presence-Änderungen wählen die betroffenen Sitzungen aus. Der Worker verarbeitet eine gemeinsame globale Änderung mit einer Auswahl. | Bei 5, 20, 100, 200 und 500 berechtigten Sitzungen sanken die Kandidatenbesuche von 80 / 1.220 / 30.100 / 120.200 / 750.500 auf **5 / 20 / 100 / 200 / 500**. 1.000 fachfremde Veröffentlichungen lösten keine Quotenprüfung aus. Alle berechtigten Sitzungen wurden weiterhin bedient. |
| 3 · Kontopool und Quotenverlauf | Die Policy liest Hostnamen und Kontometadaten aus demselben Owner-Stand und verwendet eine Gruppierung pro Durchlauf. Verschlüsselte Auth-Daten werden pro gültigem Stand gemeinsam geladen. Die Pace-Berechnung hält ein rollendes Fenster samt Anker vor seiner Grenze und ergänzt es über neue Eingangs-IDs. | 100 Hosts mit 100 Scopes erzeugten vorher 200 und danach **0 Hostnamen-SELECTs** je Policy-Durchlauf. Der Median der Prozess-CPU sank von 7,08 auf 0,75 ms über fünf Serien mit je 20 Durchläufen und simuliertem SQL. Im echten MySQL-Test brauchte Pace anfangs zwei Abfragen, bei Wiederholung null, beim nächsten Datenpunkt eine. Späte Beobachtungen und die Löschung von Verlauf wurden mitgetestet. |
| 4 · Retention | Der Owner plant mit begrenzten Vorschauseiten und prüft fällige Kandidaten in ihrer Transaktion auf Alter und aktuellen Schutz. Bei sechs aufeinanderfolgenden Fälligkeiten benötigten warme Receipt-Seiten keine neue Kandidatenabfrage. Die Oberfläche erhält ein eigenes Ereignis für den Retention-Status. Fachliche Streams werden nur bei einer Änderung ihrer Daten benachrichtigt. | Tests decken identische Zeitstempel, spätere Fälligkeit, neues Schutzwissen und die Freigabe geschützter Arbeit ab. 2.000 Rückstände liefen in 20 Transaktionen. Manuelle Läufe behalten ihren dauerhaft abfragbaren Status. Bei Fälligkeiten aus fünf Minuten Produktion senkte die Bündelung den Aufwand von 256 auf 18 MySQL-Commits und von 248 auf 14 Löschanweisungen. Alle 467 internen Quittungen wurden entfernt. |
| 5 · Quittungen | Interne, bereits durch ihre Domäne abgesicherte Arbeit erzeugt keine zusätzliche Befehlsquittung. Extern wiederholbare Befehle behalten Ergebnis oder Ablaufmarke und prüfen vor dem Replay die aktuelle Berechtigung. | MySQL-Tests unterbrechen die Verarbeitung vor dem Commit und nach dem Commit vor der Bestätigung. Nach erneutem Start bleiben genau die festgeschriebene Domänenänderung und der zugehörige ausstehende Effekt sichtbar. Externe Wiederholungen und abgelaufene Ergebnisse wurden nochmals geprüft. |
| 6 · Portal und Topologie | Topologie und Companion-Aktivität lesen Verbindungen, Arbeitsstatus und Zeitstempel aus dem Owner. Chat-Vorschauen laden die benötigten verschlüsselten Felder der sichtbaren Zeilen. Gleichzeitige Leser teilen die Abfrage. Der Cache ist pro Owner und Inhaltsart auf 1.024 Einträge und 4 MiB begrenzt. | Der reine Metadatenpfad braucht auch bei offenen Anfragen **0 Inhaltsabfragen**. Geänderte Prompts erhalten eine neue Cache-Version. Bindung, Berechtigungen und sichtbare Inhalte werden an der Auslieferungsgrenze nochmals geprüft. HTTP-Tests entziehen während einer laufenden Anfrage die Berechtigung. |
| 7 · Streams und Nachrichten | Owner-Transaktionen reichen betroffene alte und neue Zeilen an ihre Abonnenten weiter. Die Protokolle werten nur passende Themen, Empfänger und Bindungen aus. Verzögerte ältere Clients behalten einen eigenen geprüften Wiederanbindungspfad. | Eine Nachrichtenänderung berechnet eine Empfängerprojektion neu, beim Umzug zwei. Fremde Schlüssel lösen keine aus. Mit je 600 Einträgen in den relevanten Companion-Tabellen führte der Livepfad null vollständige Tabellenlesungen aus. Drei Portal-Aliase benötigten drei Primärschlüsselzugriffe. Bei 500 fremden Nachrichten braucht ein leerer Claim nur die zugehörigen Indexzugriffe und schreibt nichts. Zustell-ID, Replay, Lesestand und aktueller Verbindungsnachweis bleiben überprüfbar. |
| 8 · Hostaktivität und Claude-Grants | Bei einem permanenten Host schreibt die erste authentifizierte Verbindung vor `ready` eine offene Transportmarkierung. Überlappende Verbindungen teilen sie. Der letzte Abbruch schreibt den beobachteten Zeitpunkt. Nach einem Owner-Ausfall erzeugt der erste Neustart aus der offenen Markierung genau eine feste Löschfrist, ohne die sichtbare Kontaktzeit zu verändern. Reine HTTP-Kontakte sichern sich weiterhin alle fünf Minuten bzw. sechs Stunden ab. Temporäre Hosts schreiben geänderte Ablaufzeiten vor der Antwort. | Der erste Lastlauf auf `82e9ef568` mit 200 Communicatoren und fünf Chromium-Tabs maß in zehn Minuten **400 Host-Updates**, insgesamt **1.604 SQL-Anweisungen**. In den drei folgenden identischen Ruheläufen entstanden jeweils null SQL-Anweisungen. Regressionstests decken einen achtstündigen Transport beider Hosttypen, überlappende Verbindungen, verzögertes Schließen, konkurrierende Löschung, Neustarts und absolute temporäre TTL ab. Identische Claude-Berichte schreiben **0 Grant-Zeilen**. Wrapper 0.9.231 meldet den Beobachtungszeitpunkt. Tests prüfen zwei Hosts, verspätete Berichte und alte Wrapper. |
| 9 · Ableitbare Daten | Der Owner leitet Suchsegmente aus dem kanonischen Shared-Memory-Text ab. Bei einer Bearbeitung wird ein älterer physischer Index einmal verworfen. Ein SQL-basierter Suchprozess materialisiert ausstehende Dokumente bei Bedarf unter Zeilensperre. Die verschlüsselte Auth-Historie bleibt vollständig. Separate Auth-Einträge entstehen nur, wenn der jeweilige Engine-Typ sie nicht exakt aus dem kanonischen Dokument rekonstruieren kann. | Direkte und parallele Suche, Bereichslesen, Versionen, Löschung und historische Auth-Einträge sind abgedeckt. Die drei stillgelegten Tabellen waren vor dem Rollout leer, zusammen rund 0,156 MiB groß und ohne eingehende Fremdschlüssel oder Views. Sie bleiben für externe Leser vorhanden und verursachten im Messfenster keine Tabellenoperationen. |

Die kontrollierten Skalierungstests messen Arbeit in genau bezeichneten Pfaden. Die Messung mit 500 Sitzungen simuliert keine gesamte Installation mit 500 gleichzeitig arbeitenden nativen Agenten. Die reale Hostmessung umfasst weitere Dienste, Wartungsaufgaben und die während des Fensters tatsächlich anfallende Arbeit.

### Vierter Rollout mit Index für Konferenzverweise

Migration `0174_conference_dispatch_reference.sql` ergänzt einen nicht eindeutigen Index auf `agent_bus_conference_members.dispatch_message_id`. Beim Entfernen alter Nachrichten kann MySQL zu den betroffenen Konferenzmitgliedern springen. Mehrere Mitglieder können auf dieselbe Nachricht zeigen. Der vorhandene Index auf Status und Dispatch-Frist bedient weiterhin den Fristen-Worker. Das SQL zur fachlichen Bereinigung bleibt identisch. [Migration 0174](../../api/src/db/migrations/0174_conference_dispatch_reference.sql) · [Drizzle-Schema](../../api/src/db/schema.ts) · [Integrationstest](../../api/test/integration/db-migrations/conference-dispatch-index.test.ts)

Bei 92 Mitgliedern in Produktion waren alle Dispatch-IDs leer. Vor dem Index untersuchten 140 Aufrufe ohne Treffer insgesamt 12.880 Zeilen in knapp drei Minuten. Ihre gesamte MySQL-Anweisungszeit betrug 36 ms. Im unmittelbaren Vorfenster der zusätzlichen Digest-Messung (21:17:11.557–21:23:17.714 UTC) wurden 0 Aufrufe mit 0 untersuchten Zeilen gezählt. Das Vergleichsfenster nach dem Wechsel lief von 21:26:24.035 bis 21:29:25.484 UTC. Im Intervall nach der Auslieferung war kein solches UPDATE fällig. Für den realen Nachweis im neuen Index dient die separat ausgeführte lesende Abfrage.

Unabhängig von neu fälligen Gesprächen lief in Produktion zweimal dieselbe lesende Abfrage mit zwei künstlichen, fehlenden Nachrichten-IDs. `EXPLAIN ANALYZE` führte die Abfrage wirklich aus. Vor der Migration las der Tabellenscan alle 92 Mitglieder. Danach lieferte der Zugriff über `idx_conference_member_dispatch_message` **0 Indexzeilen**. Der schreibende Plan für eine einzelne fehlende Nachricht wählte ebenfalls den neuen Index. Der Test veränderte keine Produktionsreferenz.

| Untersuchte Zeilen im isolierten MySQL-8.4.13-Versuch | 92 Mitglieder, vorher → nachher | 10.000 Mitglieder, vorher → nachher |
|---|---:|---:|
| UPDATE mit einer fehlenden ID, alle Referenzen leer | 92 → **0** | 10.000 → **0** |
| UPDATE mit 100 fehlenden IDs | 92 → 92 | 10.000 → **0** |
| UPDATE mit einer gemeinsamen ID und zwei betroffenen Mitgliedern | 92 → **4** | 10.000 → **4** |
| Gemischtes UPDATE mit 100 IDs und drei betroffenen Mitgliedern | 92 → 92 | 10.000 → **6** |

Ein unabhängiger Subagent führte die echten SQL-Anweisungen mit demselben Bestand vor und nach der Migration aus. In drei Wiederholungen stimmten die Zeilenzähler überein. Alle tatsächlich passenden Verweise wurden gelöst, fremde Verweise blieben erhalten. Bei 92 Mitgliedern bevorzugte der Optimierer für die Liste mit 100 IDs weiterhin den kurzen Tabellenscan. Das gezielte Setzen und Lösen per Mitglieds-Primärschlüssel berührte jeweils eine Zeile. Bei 10.000 Mitgliedern lagen seine Medianzeiten über 35 lokale Wiederholungen bei 262 → 251 und 303 → 352 Mikrosekunden. In beiden Größen wurde das Migrations-SQL zweimal ausgeführt. Es erzeugte genau einen Index. Der erste Lauf dauerte 12,73 bzw. 28,58 ms, die Wiederholung 0,62 bzw. 0,53 ms.

TypeScript, ESLint (0 Fehler, 233 bestehende Warnungen), Paketbau und Schema-Prüfung bestanden auf `6b3c114d0`. Die 40 fokussierten Testsuiten für Migrationen, Aufbewahrung und Konferenzen enthielten 238 bestandene Tests und einen übersprungenen optionalen Latenzbenchmark. Die vollständige API-, Browser- und Wrapper-Abnahme der vorherigen Stände ist weiter unten ausgewiesen. Für den Indexnachtrag wurden diese Gesamtläufe nicht erneut ausgeführt. Auf einer frischen MySQL-8.4.13-Datenbank installierte das offizielle Image alle 155 Migrationen, lief als UID 10001 mit schreibgeschütztem Root-Dateisystem und belegte die Datei- und Datenbanksperren. Health, Dashboard, vier Engine-Versionen und beide geschützten Routen antworteten wie erwartet. Nach SIGTERM endete die API in 0,96 Sekunden mit Exit 0, geschlossenem Listener und freier MySQL-Sperre.

Auf `docker01.uggs.io` wurde das freigegebene Skript `scripts/deploy.sh --service api` ausgeführt. Migration 0174 lief in 51 ms und ihr Ledger-Eintrag hat die SHA-256-Prüfsumme `38fd23010d72c1cedeeb1efd16a0fa3f9d41c6fd4cebfd06967715cc45e414c8`. Der Index ist sichtbar, nicht eindeutig und enthält genau die gewünschte Spalte. Das produktive Image `baac15a7ff7d` und das lokal geprüfte Image enthalten dasselbe Server-Bundle (`sha256:fda7c977e80e90db409e847d178eff93199f5c22dccbb1ab7d905e5eddb9b4f8`). Beim geplanten Owner-Wechsel sah der öffentliche Healthcheck alle vier Sekunden insgesamt 9 Antworten mit HTTP 502 zwischen 21:25:36 und 21:26:08 UTC. Die erfolgreichen Nachbarabfragen begrenzen den Zeitraum auf rund 32 bis 40 Sekunden. Danach antworteten Health und Readiness intern und öffentlich mit 200. Dashboard, Zugriffsschutz, die vier Engine-Endpunkte, die Manifestgrößen und SHA-256-Werte von fünf Wrapper-Artefakten, der authentifizierte MCP-Zugriff und alle sieben Compose-Dienste wurden erneut geprüft.

| Messgröße | Vor den neun Änderungen | Dritter Rollout mit viel Nachrichtenbereinigung | Vor Index-Rollout | Nach Index-Rollout |
|---|---:|---:|---:|---:|
| Zeitfenster UTC | 18:45:26–18:48:22 | 21:06:38–21:09:35 | 21:15:23–21:18:20 | 21:26:24–21:29:20 |
| Dauer, Sekunden | 176,72 | 176,74 | 176,85 | 176,97 |
| CPU des Hosts, % aller acht logischen CPUs | 11,85 | 6,94 | 13,00 | 6,42 |
| API-CPU / MySQL-CPU, % eines Kerns | 25,7 / 3,0 | 23,0 / 2,7 | 8,4 / 2,2 | 7,2 / 2,0 |
| MySQL Questions/s einschließlich Beobachter | 27,16 | 13,19 | 1,79 | 1,50 |
| Gelesene / geänderte InnoDB-Zeilen je Sekunde | 126,60 / 3,81 | 98,40 / 6,40 | 10,78 / 2,24 | 6,06 / 2,01 |
| InnoDB-Zeilen eingefügt / aktualisiert / gelöscht | 1 / 401 / 271 | 19 / 399 / 713 | 24 / 116 / 257 | 8 / 88 / 259 |
| Anweisungen mit Anwendungs-Digest | 4.555 | 2.075 | 196 | 168 |
| Transaktionen mit Owner-Fence | 195 | 199 | 44 | 41 |
| Receipt-DELETEs / damit entfernte Altzeilen | – / – | 9 / 302 | 8 / 257 | 9 / 259 |
| Entfernte Altzeilen je Receipt-DELETE | – | 33,6 | 32,1 | 28,8 |
| Redo in KiB / InnoDB-Fsyncs | 1.066 / 1.116 | 2.076 / 1.490 | 659 / 550 | 355 / 379 |

Das letzte Intervall begann unmittelbar nach dem API-Neustart. Die Intervalle umfassen unterschiedliche Arbeit, darunter Wiederverbindungen und die jeweils fälligen Löschungen. Den Effekt des zusätzlichen Index zeigen die untersuchten Zeilen bei gleicher Eingabe. Die Host-CPU umfasst alle Dienste und alle acht logischen CPUs. API und MySQL sind jeweils als Anteil eines Kerns angegeben.

### Dritter Rollout und Nachmessung der Quittungsbereinigung

`docker01.uggs.io` wechselte auf `01a98fbbd`, Image `8c8b32fe0278`. Die Prüfsumme des produktiven Server-Bundles stimmt mit dem separat gebauten und getesteten lokalen Image überein. Der reguläre Lauf von `scripts/deploy.sh --service api` erstellte API und Advisor neu, startete den Media-Worker und bestätigte das bestehende Schema. Alle sieben Compose-Dienste liefen, die sechs konfigurierten Healthchecks waren grün. Beim geplanten Owner-Wechsel sah der öffentliche Healthcheck alle vier Sekunden insgesamt 11 Antworten mit HTTP 502 zwischen 21:02:41 und 21:03:21 UTC. Die erfolgreichen Nachbarabfragen begrenzen den Zeitraum auf rund 40 bis 48 Sekunden. Danach lieferten Health, Readiness und Dashboard intern und öffentlich HTTP 200. Die beiden geschützten Routen antworteten ohne Zugang mit 401. Die Versionen aller vier Engines und die fünf Wrapper-Artefakte wurden erneut validiert. Der authentifizierte Agent konnte seine Sitzung, die Flottenliste, Konten, Quote und Shared Memory lesen. Die Flottensicht meldete 9 weitere Agenten online.

| Messgröße | Zweiter Rollout, Kontrolle | Zweiter Rollout, letzte Kontrolle | Endstand, erstes Fenster | Endstand, zweites Fenster |
|---|---:|---:|---:|---:|
| Zeitfenster UTC | 20:08:12–20:11:09 | 20:47:40–20:50:37 | 21:03:39–21:06:36 | 21:06:38–21:09:35 |
| Dauer, Sekunden | 176,83 | 176,93 | 177,38 | 176,74 |
| CPU des Hosts, % aller acht logischen CPUs | 7,40 | 8,26 | 9,18 | 6,94 |
| API-CPU / MySQL-CPU, % eines Kerns | 14,2 / 2,4 | 9,3 / 2,5 | 21,8 / 2,8 | 23,0 / 2,7 |
| MySQL Questions/s einschließlich Beobachter | 7,05 | 7,52 | 12,33 | 13,19 |
| Gelesene / geänderte InnoDB-Zeilen je Sekunde | 11,51 / 4,11 | 17,08 / 4,20 | 103,30 / 5,82 | 98,40 / 6,40 |
| InnoDB-Zeilen eingefügt / aktualisiert / gelöscht | 54 / 379 / 294 | 17 / 439 / 287 | 18 / 261 / 753 | 19 / 399 / 713 |
| Anweisungen mit Anwendungs-Digest | 937 | 1.039 | 1.949 | 2.075 |
| Transaktionen mit Owner-Fence | 241 | 226 | 194 | 199 |
| Receipt-DELETEs / damit entfernte Altzeilen | 163 / 277 | 157 / 256 | 9 / 255 | 9 / 302 |
| Entfernte Altzeilen je Receipt-DELETE | 1,7 | 1,6 | 28,3 | 33,6 |
| Redo in KiB / InnoDB-Fsyncs | 855 / 1.208 | 1.054 / 1.281 | 2.017 / 1.472 | 2.076 / 1.490 |

Unmittelbar vor dem letzten Wechsel liefen 157 Receipt-DELETEs für 256 fällige Altzeilen. Im ersten Fenster nach dem Wechsel wurde fast dieselbe Menge Altzeilen fällig. 9 DELETEs entfernten 255 Zeilen. Auf der endgültigen API waren es im zweiten Fenster 9 für 302 Zeilen. Im Vergleich von letzter Kontrolle und zweitem Fenster änderte sich die Zahl entfernter Quittungen je Löschanweisung von 1,6 auf 33,6. Über alle fachlichen Vorgänge schrieb der Owner im gleichen Vergleich 226 und 199 dauerhafte Fortschrittsmarken. Die logischen Altzeilen bleiben bis zu ihrer Fälligkeit in MySQL. Ihre Entfernung erfordert auch bei optimaler Bündelung weiterhin InnoDB-Schreibarbeit.

Gegenüber dem Ausgangsstand `d9ba4e728` änderten sich die Werte von 27,16 auf 13,19 MySQL-Questions/s, von 126,60 auf 98,40 gelesene und von 3,81 auf 6,40 geänderte InnoDB-Zeilen/s. Die API-CPU ging von 25,7 auf 23,0 % eines Kerns, die CPU des gesamten Hosts von 11,85 auf 6,94 % seiner acht logischen CPUs. Reconnects, neue Arbeit und weitere Dienste liefen in diesen kurzen Produktionsfenstern regulär weiter. Die isolierten Versuche unten zeichneten dieselben Eingaben vor und nach den Änderungen auf.

### Gesprächsbereinigung während des dritten Rollouts

In den Abschlussfenstern wurden neben alten Quittungen auch alte Bus-Nachrichten und Gespräche fällig. In der letzten Kontrolle vor dem Wechsel liefen 13 Bereinigungen für Gespräche, in den beiden Fenstern danach 142 und 140. Im zweiten Fenster entfernten die zugehörigen SQL-Digests **236 Nachrichten, 140 Gespräche und 31 Aufgabenergebnisse**. Zusammen mit 302 internen Quittungen erklärt das 709 der 713 im Fenster gezählten InnoDB-Löschungen. Dadurch stieg die Gesamtzahl geänderter Zeilen von 3,81/s vor dem ersten Rollout auf 6,40/s im Schlussfenster. Die Zahl der ausgeführten Receipt-DELETEs sank bei vergleichbarem Datenvolumen um 94 %. Die Messfenster haben unterschiedliche fachliche Arbeit bedient.

Beim Aufräumen eines Gesprächs löste der Owner mögliche Verweise aus Konferenzen. Ein UPDATE über `agent_bus_conference_members.dispatch_message_id` prüfte im Schlussfenster 12.880 Zeilen in 140 Aufrufen, änderte null und belegte insgesamt **36 ms MySQL-Anweisungszeit**. Ein lesendes `EXPLAIN` mit künstlicher ID bestätigte den vollständigen Tabellenzugriff auf geschätzt 92 Zeilen. Der damalige Produktionsindex mit `dispatch` im Namen deckte `(state, dispatch_deadline_at)` ab. Ein Index auf `dispatch_message_id` fehlte zu diesem Zeitpunkt. Die Prüfung dieses einzelnen Verweises erklärte einen erheblichen Teil der gemessenen Lesezugriffe. Der kleine Zeitaufwand erlaubt keine entsprechende Zuschreibung der API-CPU.

Die Messung führte zur Migration 0174. Der vierte Rollout weiter oben dokumentiert den Index auf `dispatch_message_id`, die Fälle mit echten Treffern sowie die Gegenprobe auf Produktion. Bei der Löschung werden die Referenzen weiterhin in derselben Owner-Transaktion gelöst. [Bereinigung von Gesprächen und Referenzen](../../api/src/services/server-retention/index.ts)

### 200 gleichzeitig sendende und empfangende Agenten

Auf einem separaten MySQL-8.4.13-Server und dem echten API- und WebSocket-Stack stellten 200 authentifizierte Communicator-Clients je einen Host und eine gebundene Sitzung. Je 50 liefen als Codex, Claude, Grok und Kimi. Jeder sendete gleichzeitig eine eigene Nachricht an seinen Nachbarn. In fünf weiteren Phasen prüften die Empfänger ihr Postfach, übernahmen genau die adressierte Nachricht mit ihrem tatsächlichen Klartext, bestätigten Annahme und Abschluss und prüften das leere Postfach. Der unabhängige SQL-Kontrollleser fand am Ende in beiden Läufen genau 200 verschiedene, im ersten Versuch abgeschlossene Nachrichten. Alle 200 TCP-Verbindungen blieben bestehen. Es gab je 1.200 Protokollaufrufe und null Provider-Anfragen. Eine Modellinferenz gehörte nicht zum Lastprofil.

| Phase mit je 200 Aufrufen | SQL vorher / nachher | Dauer vorher / nachher, s | p95 vorher / nachher, s |
|---|---:|---:|---:|
| Nachricht senden | 1.800 / 1.800 | 53,996 / 53,659 | 51,351 / 50,975 |
| Postfach lesen | 0 / 0 | 0,331 / 0,767 | 0,326 / 0,763 |
| Nachricht übernehmen und entschlüsseln | 1.400 / 1.400 | 8,015 / 6,376 | 7,629 / 6,030 |
| Annahme bestätigen | 1.400 / 1.400 | 7,617 / 6,390 | 7,245 / 6,119 |
| Abschluss bestätigen | 1.400 / 1.400 | 8,141 / 5,684 | 7,607 / 5,204 |
| Leeres Postfach prüfen | 0 / 0 | 0,131 / 0,226 | 0,127 / 0,218 |

Verglichen wurden die API-Stände `3983a40e6` und `01a98fbbd` mit identischem Testcode. Jede Phase begann mit 200 gleichzeitig offenen Anforderungen. Für die gesamte Runde brauchten sie 78,24 und 73,11 Sekunden. Der fachliche Durchsatz betrug 2,56 und 2,74 vollständig abgeschlossene Nachrichten pro Sekunde. Die Anwendung führte 6.000 und 6.000 Treiberaufrufe einschließlich Transaktionsgrenzen aus, davon 800 und 800 bestätigte Schreibtransaktionen. Der Node-Testprozess einschließlich Clients verbrauchte 8,27 und 8,09 CPU-Sekunden. Die MySQL-cgroup verbrauchte in den sechs Phasen 2,62 und 2,67 CPU-Sekunden. Der Sendeburst und die serialisierte Bestätigung setzen der Aussage zur Flottengröße eine konkrete Grenze.

Die globale Owner-Warteschlange serialisiert auch unterschiedliche Absender. Die vier schreibenden Protokollschritte benötigen jeweils eine bestätigte Transaktion. Im Sendefenster des Endstands verbrauchte Node einschließlich Clients 2,54 CPU-Sekunden, MySQL 1,09. Ein passiver Mitschnitt der Paketlängen und Zeitstempel im privaten Testnetz ordnete 5,04 Sekunden den 200 COMMIT-Antworten zu. Die 200 Kompatibilitätsabfragen nach bereits vorhandenen Nachrichten benötigten zusammen 0,051 Sekunden im Datenbanknetz. Auch eine leere Antwort lieferte pro Anfrage 7.884 Byte Spaltenmetadaten. Vor der folgenden Transaktion wurden insgesamt 45,94 Sekunden auf der Client- und Transportstrecke beobachtet. Welcher Bestandteil diese Zeit verursacht, ist offen.

Die Testdatenbank verwendete ein dauerhaftes lokales Btrfs-Volume, rootless Podman-Netzwerk und aktiviertes MySQL-Binlog. Ihr über Aufbau und Prüfung kumuliertes COMMIT-Mittel lag bei 36,55 ms. In Produktion war das Binlog aus, das vergleichbare kumulierte Mittel lag bei 1,71 ms über 2,86 Millionen COMMITs. Beide Datenbanken verwendeten InnoDB-Flush bei jedem COMMIT, Doublewrite und O_DIRECT. Die Wartezeit des lokalen Bursts ist deshalb als lokaler Messwert ausgewiesen. Für die Produktivflotte fehlt ein entsprechender gleichzeitiger Sendeburst.

### Zehn Minuten mit 200 Communicatoren und fünf Browser-Tabs

Auf `biest.eulie.de` bediente der echte API-Server 200 simulierte Communicator-Clients über TCP mit je einer registrierten Protokollsitzung. Codex, Claude, Grok und Kimi stellten je 50. Fünf echte Chromium-Tabs hatten das Admin-Portal geöffnet. Ein eigener MySQL-8.4.13-Prozess gehörte ausschließlich diesem Versuch. Die Messung begann nach dem Verbinden und Laden der Ansichten und endete vor dem absichtlich ausgelösten Reconnect. In allen vier Läufen waren Browser-Build, Testcode, Hilfsfunktionen und Paketstände identisch. Der erste Stand enthielt schon den Großteil der neun Optimierungen.

| Messwert im Ruhefenster | Erster integrierter Stand `82e9ef568` | Nach Host- und Dashboard-Korrektur `d49e4c04a` | Erster Rollout `c582575bd` | Zweiter Rollout `50a44d9e6` |
|---|---:|---:|---:|---:|
| Uhrzeit UTC, jeweils 600 s | 17:42:38–17:52:38 | 18:15:44–18:25:44 | 18:29:39–18:39:39 | 19:34:53–19:44:53 |
| Anwendungs-SQL einschließlich Transaktionsgrenzen | 1.604 | 0 | 0 | **0** |
| Browser-Fetch/XHR | 2.506 | 0 | 0 | **0** |
| Fachliche WebSocket-Frames an Browser oder Communicator | 2.005 | 0 | 0 | **0** |
| Erfolgreiche Autorisierungserneuerungen / erneuerte Streams | 200 / 200 | 200 / 200 | 200 / 200 | **200 / 200** |
| Node-Prozess inklusive simulierter Clients, % eines Kerns | 2,316 | 0,640 | 0,650 | **0,571** |
| MySQL inklusive eigener Grundlast, % eines Kerns | 0,455 | 0,245 | 0,263 | **0,260** |

Die 1.604 Anweisungen des ersten Stands setzten sich aus 400 Host-Updates, einem vermeidbaren Quoten-Snapshot und je 401 Owner-Fence-Updates, `BEGIN` und `COMMIT` zusammen. Auf den geprüften Produktionsrevisionen `c582575bd` und `50a44d9e6` entfiel diese Arbeit in jeder der zehn einzelnen Minuten. Die Verbindungen blieben aktiv. Wir zählten 8.000 Pong-, 200 State-Ping- und 100 Browser-Ping-Frames. Nach dem Wiederverbinden aller Tabs erhielt die Oberfläche fünf neue Hello-Frames und der Hosts-Tab zeigte die während der Unterbrechung verpasste Änderung. Die 62 absichtlichen HTTP-Anfragen dieser Wiederherstellung liegen außerhalb des Ruhefensters.

Zum Nachvollziehen dient `api/test/integration/control-plane/idle-observation.test.ts` mit `TEST_USE_DB=1`, einer isolierten `TEST_DATABASE_URL`, `OWNER_IDLE_SECONDS=600`, `OWNER_IDLE_COMMUNICATORS=200`, `OWNER_IDLE_TABS=5`, `OWNER_IDLE_DELEGATE_LIVENESS=1` und `OWNER_IDLE_BRIDGE_TTL=900`. Der Versuchsaufbau erfasst den ganzen Node-Prozess und die MySQL-cgroup. Er prüft unbeabsichtigte Arbeit zwischen fachlichen Ereignissen. Die 500-Sitzungen-Probe in Befund 2 erfasst gesondert die Arbeit beim Eintreffen einer globalen Quotenänderung.

### Warum die erste Bündelung im laufenden Betrieb zu selten griff

Die erste zusätzliche Bündelung senkte im gleichmäßig gestaffelten 450-Zeilen-Versuch die Commit-Zahl von 301 auf 83. In Produktion waren beim zweiten Rollout jedoch in drei Fenstern von je knapp drei Minuten weiterhin **168, 120 und 163 Receipt-DELETEs** für **383, 274 und 277** alte Quittungen zu sehen. Bei den einzelnen Zählern können die getrennten Abrufzeitpunkte an den Fenstergrenzen um eine Zeile abweichen.

Zwei schreibgeschützte, zeitlich begrenzte Abfragen erklärten den Unterschied. Die ersten 101 internen Fälligkeiten auf dem Altersindex lagen höchstens 62 Sekunden auseinander, 56 davon in den nächsten 30 Sekunden. Die 101 ältesten verfügbaren externen oder historischen Ergebnisse stammten dagegen aus dem Oktober. **Alle 101** hatten weiterhin einen gültigen Schutz aus dem Nachrichtenstatus. Kein einziger dieser 101 Fälle bezog seinen Schutz über die Outbox. Für den nachfolgenden Vergleich wurden nur Zeitabstände aus den Altersindizes und die Anzahl geschützter Einträge übernommen. Die nächsten fünf Minuten enthielten 467 interne und zwei externe Fälligkeiten.

Auf `50a44d9e6` genügte ein einziger dauerhaft geschützter Schlüssel, damit sich eine produktive Bereinigung nach einer Sekunde erneut einplante. Wenn währenddessen immer weitere interne Zeilen fällig wurden, unterbrach kein leerer Lauf diesen Takt. Unabhängig davon konnte die Vorschau auf eine externe Frist oder auf mehr als 100 anstehende interne Schlüssel den Worker zu weitgehend einzelnen Löschungen zurückbringen. Eine Änderung am Kontaktzeitpunkt oder an den Aufbewahrungsfristen war dafür nicht erforderlich.

### Getrennte Fristen für interne und externe Quittungen

Der Owner sammelt reguläre interne Löschungen an 30-Sekunden-Grenzen. Sie benötigen weder einen eigenen Datenbankeintrag für den Timer noch eine Uhr pro Agent. Die nächste externe Fälligkeit hat einen eigenen Termin. Die Bereinigung kann unmittelbar benachbarte Fristen in einer Transaktion verarbeiten, solange keine interne Quittung dadurch länger als 30 zusätzliche Sekunden wartet. Eine dauerhaft geschützte Quittung bleibt geparkt, bis sich ihr Schutz ändert. Ein manueller Lauf und eine tatsächlich neu freigegebene interne Quittung dürfen unmittelbar fällige Daten mitnehmen. Jede schreibende Transaktion prüft erneut Alter und Schutz und bearbeitet höchstens 100 Quittungen. Volle konkurrierende Klassen teilen sich die folgenden Batches, damit beide weiterkommen. Beim Neustart baut der Owner die Vorschau aus den vorhandenen Indizes auf.

Für den A/B-Vergleich wurden die anonymisierten Zeitabstände aus fünf Minuten Produktion in einer isolierten MySQL-8.4.13-Datenbank wiedergegeben. Je 467 interne Quittungen wurden fällig. Zwei externe Ergebnisse erreichten ihre Frist bei +156,377 und +260,201 Sekunden. Weitere 101 externe Ergebnisse blieben durch Nachrichten geschützt. Ein instrumentierter Treiber zählte die tatsächlich ausgeführten Löschanweisungen und Verbindungs-Commits.

| Messwert nach 300 Sekunden | Zweiter Rollout | Endgültige Fassung |
|---|---:|---:|
| Physische MySQL-Commits | 256 | **18** |
| SQL-DELETEs auf internen Quittungen | 248 | **14** |
| Entfernte interne Quittungen | 466 | **467** |
| Indexierte Seitenabfragen | 7 | **7** |
| Geschützte externe Ergebnisse erhalten | 101 | **101** |
| Externe Ergebnisse zu Ablaufmarken reduziert, Sekunden ab Beginn | 157,000 / 261,082 | **156,377 / 260,201** |

Die Tests decken zusätzlich konkurrierende volle Seiten beider Klassen, langsame Commits, einen rückwärts springenden Zeitgeber und historische UTC-Zeitstempel ab. Unter 1.000 gleichzeitig fälligen Quittungen jeder Klasse kamen beide Klassen voran. Die gemeinsame Grenze von 100 Änderungen und die Pause zwischen vollen Batches blieben erhalten. Extern wiederholbare Befehle behalten ihre Ablaufmarke und ihre Prüfung der Zugriffsrechte.

### Zweiter Rollout und verbliebene Einzeltransaktionen

Der zweite Rollout verwendete Commit `50a44d9e6`, Image `7c27b8024532`. Das produktive `server.js` und das lokal geprüfte Image lieferten dieselbe SHA-256-Prüfsumme `feef97a147977ec74a7176304aab1eae278be33e04e46f7c864540214c93aaa4`. Der reguläre Rollout bestätigte das bestehende Schema. Beim Owner-Wechsel sah der öffentliche Vier-Sekunden-Healthcheck zehn Antworten mit HTTP 502 zwischen 19:56:51 und 19:57:27 UTC. Die erfolgreichen Nachbarabfragen begrenzen die Unterbrechung auf rund 36 bis 44 Sekunden.

Health und Readiness antworteten intern und öffentlich mit 200, ebenso das Dashboard. Die geschützte Admin- und die Companion-Schnittstelle verlangten die Anmeldung (401). Der angemeldete MCP-Client prüfte die Agentenliste, Quote, Konto und Shared Memory. Zu diesem Zeitpunkt waren 14 Agenten online. Für alle vier Engines stimmten Versionsmetadaten und Linux-Prüfsumme. Die fünf Plattformartefakte des ausgelieferten Wrappers 0.9.231 stimmten in Dateigröße und SHA-256 mit ihren Manifesten überein. Alle sieben Compose-Dienste liefen. Die sechs Dienste mit konfiguriertem Healthcheck meldeten `healthy`.

| Messgröße | Erster Rollout, Kontrolle | Erster Rollout, letzte Kontrolle | Neuer Stand, erstes Fenster | Neuer Stand, zweites Fenster |
|---|---:|---:|---:|---:|
| Zeitfenster UTC | 19:08:37–19:11:34 | 19:46:04–19:49:01 | 19:58:15–20:01:12 | 20:01:13–20:04:10 |
| Dauer, Sekunden | 176,75 | 177,06 | 176,76 | 176,81 |
| CPU des Hosts, % aller acht logischen CPUs | 6,79 | 10,01 | 6,27 | 8,68 |
| API-CPU / MySQL-CPU, % eines Kerns | 9,2 / 2,5 | 13,5 / 2,5 | 10,3 / 2,4 | 19,9 / 2,7 |
| MySQL Questions/s einschließlich Beobachter | 6,40 | 7,23 | 5,86 | 9,58 |
| Gelesene / geänderte InnoDB-Zeilen je Sekunde | 31,90 / 3,55 | 12,18 / 5,31 | 18,83 / 3,81 | 42,99 / 5,32 |
| InnoDB-Zeilen eingefügt / aktualisiert / gelöscht | 27 / 313 / 288 | 39 / 478 / 423 | 11 / 267 / 395 | 43 / 497 / 401 |
| Anweisungen mit Anwendungs-Digest | 818 | 985 | 766 | 1.381 |
| Transaktionen mit Owner-Fence | 223 | 237 | 211 | 246 |
| Receipt-DELETEs / damit entfernte Altzeilen | 167 / 272 | 169 / 415 | 168 / 383 | 120 / 274 |
| Entfernte Altzeilen je Receipt-DELETE | 1,6 | 2,5 | 2,3 | 2,3 |
| Redo in KiB / InnoDB-Fsyncs | 978 / 1.201 | 1.085 / 1.247 | 905 / 1.081 | 1.434 / 1.350 |

In der letzten Kontrolle auf dem ersten Rollout entfernten 169 DELETE-Anweisungen 415 alte Quittungen. Im zweiten Fenster dieses Stands waren es 120 DELETE-Anweisungen für 274 alte Quittungen. Die mittlere Zahl gelöschter Quittungen je Anweisung änderte sich von 2,5 auf 2,3. Der Owner schrieb im gleichen Vergleich 237 und 246 Fortschrittsmarken für alle seine Transaktionen. Das Intervall für externe und historische Ergebnisklassen kann zusätzliche Läufe auslösen. Die Anzahl tatsächlich fälliger Zeilen unterscheidet sich von Fenster zu Fenster.

Gegenüber dem Ausgangsstand `d9ba4e728` änderten sich die Werte im zweiten Fenster von 27,16 auf 9,58 MySQL-Questions/s, von 126,60 auf 42,99 gelesene InnoDB-Zeilen/s und von 3,81 auf 5,32 geänderte InnoDB-Zeilen/s. Die API benötigte 19,9 % eines Kerns nach zuvor 25,7 %, MySQL 2,7 % nach 3,0 %. Der ganze Host lag bei 8,68 % nach 11,85 % seiner acht logischen CPUs. Diese kurzen Produktionsfenster enthalten reguläre Flottenarbeit und alle übrigen Hostdienste. Die reale Verteilung geschützter und fälliger Zeilen erwies sich als entscheidend für die Einsparung bei den Schreibtransaktionen.

### Erster Versuch zur Bündelung physischer Receipt-Löschungen

Die Nachmessung des ersten Rollouts zeigte, dass die fünf wiederholten Kandidatenabfragen verschwunden waren, der Owner aber weiterhin für sehr kleine Mengen jeweils eine Transaktion mit Fence-Update und Commit brauchte. Die ergänzende Änderung `50a44d9e6` bündelt die physische Löschung interner Quittungen bei einem Mindestalter von sieben Tagen in geeigneten 30-Sekunden-Zeitfenstern.

Der erste Lauf nach dem Start behält den bisherigen Termin. Danach arbeitet der Owner mit seiner auf 100 Schlüssel begrenzten Vorschauseite. Nur wenn diese den Zeitraum abdeckt und genug Abstand zur folgenden externen Frist lässt, wartet der Worker auf die nächste 30-Sekunden-Grenze. Eine konkurrierende externe oder Legacy-Frist, ein unbekannter Folgeschlüssel oder ein möglicher Nachlauf durch die einsekündige Batch-Pause führen zum bisherigen früheren Termin. Vor jedem SQL-Delete prüft die Transaktion das tatsächliche Alter und den aktuellen Schutz. Ein explizit angeforderter Lauf sowie die Freigabe einer vorher geschützten Quittung können bereits berechtigte Daten sofort mitnehmen. Der Owner veröffentlicht Cursor und neue Frist erst nach dem bestätigten Commit.

Bei **450** gleichmäßig über fünf Minuten fällig werdenden internen Quittungen und zwei sechs Minuten später fälligen externen Ergebnissen benötigte der Vorgänger **301**, dieser Zwischenstand **83 echte MySQL-Commits**. Alle 450 Zeilen wurden entfernt. Die beiden Ergebnisse blieben bis zu ihrem Fälligkeitszeitpunkt von +360,250 Sekunden abrufbar. Die 62 gezielten Prüfungen umfassten außerdem die externe/Legacy-Frist nur 250 ms nach dem internen Fenster, zwei volle Seiten mit 200 internen Zeilen, einen nachträglichen Schutz, die Freigabe, beide Ausgänge eines ungewissen Commits und 2.000 rückständige Einträge. Die gemeinsame Grenze von 100 Änderungen je Runde und die einsekündige Pause begrenzen weiterhin den Durchsatz unter Überlast.

### Erster Rollout und Nachmessung auf docker01

Am 3. Dezember 2026 wechselte `docker01.uggs.io` von `d9ba4e728` auf `c582575bd`. Die vier Migrationen `0170` bis `0173` benötigten auf der laufenden Datenbank 2.529, 2, 610 und 167 ms. Die beiden neuen Indizes, der Installationszeitpunkt und das Feld für Host-Recovery wurden anschließend direkt im Produktionsschema bestätigt. Das API-Image hatte die Kennung `3f86db42e59c`. Der öffentliche Vier-Sekunden-Healthcheck sah beim geplanten Owner-Wechsel elfmal HTTP 502, zuerst um 18:57:18 UTC, zuletzt um 18:57:58 UTC. Die benachbarten erfolgreichen Antworten um 18:57:14 und 18:58:02 begrenzen die beobachtete Unterbrechung auf rund 40 bis 48 Sekunden.

Die drei früheren Kontrollfenster auf derselben Vorversion, jeweils knapp drei Minuten, ergaben 29,43–30,41 MySQL-Questions/s, 29,5–35,2 % eines Kerns für die API und 3,2–3,3 % für MySQL. Unmittelbar vor dem Rollout lag die Last niedriger. Die folgende Tabelle verwendet dafür die letzte Vergleichsmessung. Alle Werte beruhen auf regulärer Flottenarbeit. In der Flottensicht waren vor und nach dem Rollout jeweils 15 Agenten online. `Questions` zählt alle Clients einschließlich der Messverbindung. Geänderte InnoDB-Zeilen und Redo/Fsync erfassen auch tatsächlich geleistete Arbeit an älteren Daten.

| Messgröße | Vor Rollout | Erstes Fenster nach Rollout | Zweites Fenster nach Rollout |
|---|---:|---:|---:|
| Fenster UTC | 18:45:26–18:48:22 | 18:58:42–19:01:39 | 19:01:41–19:04:37 |
| Länge in Sekunden | 176,72 | 177,13 | 176,80 |
| CPU des gesamten Hosts, % aller acht logischen CPUs | 11,85 | 8,62 | 7,58 |
| API-CPU, % eines Kerns | 25,7 | 14,7 | 9,7 |
| MySQL-CPU, % eines Kerns | 3,0 | 2,6 | 2,5 |
| MySQL Questions/s, einschließlich Beobachter | 27,16 | 7,57 | 6,06 |
| Anweisungen mit Anwendungs-Digest, insgesamt | 4.555 | 998 | 795 |
| InnoDB gelesene Zeilen/s | 126,60 | 24,13 | 14,06 |
| InnoDB eingefügte / aktualisierte / gelöschte Zeilen | 1 / 401 / 271 | 75 / 385 / 293 | 21 / 288 / 300 |
| InnoDB geänderte Zeilen/s | 3,81 | 4,25 | 3,44 |
| Von Anwendungsanweisungen untersuchte Zeilen | 24.276 | 3.997 | 2.264 |
| InnoDB-Redo in KiB / Fsyncs | 1.066 / 1.116 | 1.054 / 1.382 | 779 / 1.078 |
| Hostnamen-Abfrage / Auth-Payload-Abfrage | 1.690 / 823 | 0 / 0 | 0 / 0 |
| Fünf bisherige Altersabfragen für Receipts, zusammen | 825 | 0 | 0 |

Das zweite Fenster erreichte 78 % weniger MySQL-Anweisungen und 89 % weniger gelesene InnoDB-Zeilen pro Sekunde als unmittelbar vorher. Die beiden häufigsten alten Einzelabfragen und die fünf Receipt-Altersabfragen verschwanden im ganzen Beobachtungszeitraum. Von den 300 im zweiten Fenster gelöschten Zeilen entfielen **281** auf interne Quittungen aus der Altinstallation. Die vier `DELETE`-Formen liefen 86-, 49-, 27- und 4-mal und betrafen genau diese 281 Zeilen. Das entspricht **166 von 213 Transaktionen** mit Owner-Fence. Ein indexiertes Lesen der ältesten und jüngsten internen Quittung ergab am 3. Dezember um 19:02:41 UTC den 26. November 19:02:42 UTC und den 3. Dezember 16:34:21 UTC. Der jüngste reguläre Altbestand erreicht damit seine Sieben-Tage-Grenze am **10. Dezember 2026 um 16:34:21 UTC**. Offene Effekte können einzelne Zeilen länger schützen.

### Zusätzliche Lastquellen im Dashboard

Ein Aufruf von `GET /admin/overview` konnte früher einen neuen ChatGPT-Abruf anstoßen. Fünf gleichzeitig geöffnete Ansichten einer Installation ohne Providerkonto erzeugten dadurch im reproduzierten Fall fünf Schreibkommandos für denselben fehlenden Zugang. Die Übersicht liest jetzt die jüngste gespeicherte Beobachtung des aktiven Kontos. Sie kann abgelaufene Werte und den Zeitstempel eines späteren Fehlers anzeigen. Der geplante Worker und die ausdrücklich ausgelöste Aktualisierung dürfen weiterhin neue Beobachtungen speichern.

Auch die Anzeige der neuesten CLI-Version hatte einen gemeinsamen Laststoß an der Grenze des stündlichen Caches. Im Versuch mit je 200 gleichzeitigen Anfragen für Codex, Claude, Grok und Kimi gingen Metadatenlesungen, Anbieterprüfungen und Cache-Schreibaufrufe jeweils von **800 auf 4** zurück. Jede Engine führt genau eine Prüfung aus und bedient alle wartenden Aufrufer. Der Test verwendete lokal kontrollierte Anbieterantworten und deckt getrennte Datenbanken, kalten Cache, erzwungene Aktualisierung und Fehler ab.

### Prüfung der Auslieferung

- Mit MySQL liefen auf `c582575bd` 11.842 Tests erfolgreich, auf `50a44d9e6` **11.847** in 837 aktiven Dateien. In beiden Durchläufen waren 27 Tests übersprungen. Auf dem zweiten Rollout erreichte die Coverage 88,04 % der Zeilen und Anweisungen, 83,88 % der Zweige und 91,05 % der Funktionen. Die konfigurierten Mindestwerte sind 65 %, 73 % und 74 %. Der echte 450-Zeilen-Versuch innerhalb der vollen Suite bestätigte nochmals **83 Commits**.
- Auf dem ersten Release bestand die reguläre API-Prüfung mit TypeScript, ESLint, Build und Vitest. Ohne MySQL liefen **10.320 Tests** erfolgreich, 1.505 wurden in diesem Modus übersprungen. Das unabhängig gebaute Compose-Image lief als UID 10001, installierte 154 Migrationen auf einer leeren MySQL-8.4.13-Datenbank und beantwortete Health, Dashboard, die vier Engine-Metadaten und die beiden geschützten Routen mit den erwarteten Statuscodes. Während des Betriebs waren Datei- und Datenbanksperre belegt. Nach SIGTERM endete der Prozess nach 0,61 Sekunden mit Exit 0, geschlossenem Listener und freigegebener Datenbanksperre.
- Auf `50a44d9e6` liefen auch Typecheck, ESLint, Paketbau und die Variante ohne Datenbank erfolgreich (10.320 bestandene, 1.510 übersprungene Tests). Das zweite unabhängig gebaute Image initialisierte wiederum alle 154 Migrationen. Es lief mit schreibgeschütztem Root-Dateisystem als UID 10001, belegte beide Owner-Sperren und antwortete für alle vier Engines. Nach SIGTERM endete es nach 0,35 Sekunden mit Exit 0. Listener und MySQL-Sperre waren frei. Die einzige zusätzliche ESLint-Warnung auf diesem Zwischenstand stammte von der Messausgabe im neuen Test. Commit `3983a40e6` gibt denselben Zähler als JSON-Zeile auf stdout aus. ESLint mit `--max-warnings 0` für die Datei, Typecheck und alle fünf betreffenden MySQL-Tests bestanden. Der Messwert blieb bei 83.
- Die Frontend-Unitprüfungen umfassten **1.257 erfolgreiche Tests**. Der Svelte-Check meldete eine bestehende Warnung und keine Fehler. Über Chromium, Firefox und WebKit bestanden im großen Browserdurchlauf **951 Fälle**, 30 waren übersprungen und 29 schlugen fehl. 28 der Fehlerbilder waren auf dem vorherigen Stand reproduzierbar. Der weitere Chromium-Fall bestand in drei direkten Wiederholungen. Die zehnminütige Prüfung mit echten Dashboard-Tabs ist gesondert ausgewiesen.
- Für cxx **0.9.231** liefen Go-Build, Vet, Standard-, Race- und Tracing-Tests, 595 Terminalprüfungen, acht Publikationsszenarien und Windows-Crosschecks. Der reguläre Build hatte im Vulnerability-Check keine erreichbaren Treffer. Auf dem Vorgänger und der Auslieferungsrevision identisch blieben eine Formatabweichung, fünf Staticcheck-Meldungen und der Treffer `GO-2026-6974` im optionalen Tracing-Build.
- Eine vormals zeitabhängige Prüfung konkurrierender Grok-Konfigurationen beobachtet jetzt die tatsächliche MySQL-Sperre der beiden Schreiber. Der Starttest des HTTP-Owners setzt seine Datenbank im Fixture-Hook auf. Die ursprüngliche Zeitgrenze für den Serverstart gilt weiterhin. Beide Änderungen betreffen den Testaufbau. Lokale Datenbankprüfungen verwendeten einen regulären MySQL-Server mit flüchtigem Datenverzeichnis.

### Abschlussprüfung auf `01a98fbbd`

Der finale Lauf mit MySQL 8.4.13 bestätigte **11.856 bestandene Tests** in 837 aktiven Dateien, 27 Tests waren übersprungen. Die Coverage erreichte 88,04 % der Anweisungen, 83,89 % der Zweige, 91,05 % der Funktionen und 88,04 % der Zeilen. Der Schema-Check und TypeScript bestanden. ESLint meldete 233 bereits vorhandene Warnungen und null Fehler. Im Modus ohne Datenbank bestanden 10.320 Tests, 1.519 waren für diesen Modus übersprungen. Paket und Compose-Image ließen sich aus dem überprüften Stand bauen.

Die separate Abnahme des offiziellen Images initialisierte 154 Migrationen auf einer leeren Datenbank. Das schreibgeschützte Image lief als UID 10001, belegte die Datei- und die MySQL-Owner-Sperre und lieferte die erwarteten Antworten für Health, Dashboard, vier Engines und beide geschützten Routen. Nach SIGTERM endete der Prozess mit Exit 0 in 0,72 Sekunden. Der Listener war geschlossen und die MySQL-Sperre frei. Lokal und in Produktion hat das Server-Bundle die SHA-256-Prüfsumme `99d5c008789a621ba7ae8ed2bf205b8ad6b2729ed1cf82bdcd8aed70a33ef6a6`. Die zusätzlichen 25 Retention-Tests liefen mit echtem MySQL. Ein zweiter Agent prüfte die Grenzfälle und den endgültigen Commit unabhängig.

### Rücknahme und Altbestand

Für eine Rückkehr zur vorherigen API ist `01a98fbbd` der zuletzt produktiv geprüfte Stand. Um ihn auf dem regulären Deploy-Pfad wiederherzustellen, den Index-Commit `6b3c114d0` auf `main` mit `git revert` zurücknehmen, den Revert nach `origin` pushen und auf `docker01.uggs.io` `scripts/deploy.sh --service api` ausführen. Die ältere API versteht die Tabelle mit dem zusätzlichen Index. Ihr Migrator meldet die neuere Ledger-Zeile als `orphaned`. Die Rücknahme erfordert weder das Löschen des Index noch eine Änderung der Daten. Die Migrationen `0170` bis `0173` ergänzen Indizes, zwei Felder und den Installationszeitpunkt der Host-Checkpoints. Bei einer Rückkehr zu einer weiter zurückliegenden Revision ist zusätzlich zu prüfen, wie deren Leser ausstehende Suchsegmente und rekonstruierbare Auth-Einträge auflösen. Regulär abgelaufene Quittungen unterliegen auch bei einer Rückkehr der Aufbewahrungsregel. Es gab ausschließlich die reguläre Bereinigung durch den Owner. Drei unbenutzte Produktionstabellen blieben erhalten. Die drei Arbeits-Worktrees und ihre integrierten Branches wurden entfernt. Ihr Code bleibt im Git-Verlauf. Die isolierten MySQL-Container, Test-Volumes, API-Images und lokalen Listener auf `biest.eulie.de` wurden freigegeben. Das reguläre Deploy-Skript bereinigte ungenutzte Docker-Images auf dem Produktionshost.

## Ergebnis der ursprünglichen Bestandsaufnahme

**Die CPU-Last konzentrierte sich im gemessenen Betrieb auf die API.** In knapp drei Minuten belegte sie im Mittel 92,9 % eines logischen CPU-Kerns, MySQL 4,1 %. Auf dem Host stehen acht logische CPUs zur Verfügung. 1.698 einzelne Hostnamenabfragen und 817 einzelne Lesevorgänge für verschlüsselte Auth-Bodies machen zusammen 52,4 % der 4.797 erfassten Anwendungsstatements in den ausgewählten SQL-Familien aus. Ihre aufsummierte SQL-Ausführungszeit betrug rund 0,62 s. Diese Abfragen lassen sich gezielt vermeiden. Die kurze aufsummierte Datenbanklaufzeit erklärt die hohe CPU-Nutzung der API nicht. Für die Node-Seite liefert die Worker-Probe unten einen eigenen Ansatz.

**Ein quadratischer CPU-Pfad ist reproduziert.** Eine unveränderte Quotenrevision mit 100 berechtigten Sitzungen verursachte im echten Quota-Worker 30.100 Kandidatenbesuche für 100 Entscheidungen. Bei 500 Sitzungen waren es 750.500. Die glatten Ergebnisse stammen aus einem isolierten Versuch mit konstanten Eingaben. Welchen Anteil dieser Pfad an den 92,9 % in Produktion hatte, bleibt offen.

**Der unmittelbarste Verfügbarkeitsbefund betrifft den nächsten API-Start.** Um 16:09:15 MEZ enthielt `agent_scope_events` exakt 96.359 Zeilen. Der untersuchte Startpfad lädt alle und verweigert den Start oberhalb von 100.000 Zeilen je Tabelle. Für diese Tabelle blieben zu diesem Zeitpunkt 3.641 weitere Zeilen bis zur Grenze. Der heutige Livebetrieb braucht vor allem offene Zustellungen und aktuelle Mitgliedschaften. Historische Inhalte können separat über ihre bestehenden Cursor lesbar bleiben.

| Eintrag | Zuerst zu bearbeiten | Begründung |
|---|---|---|
| 1 | Kaltstart von der Scope-Historie entkoppeln | Harte, konkret nahe Grenze bei einer für den Start vollständig gelesenen Tabelle |
| 2 | Arbeitsaufträge pro betroffener Sitzung auswählen | Quadratischer Aufwand im isolierten Versuch bestätigt |
| 3 | Kontowahl und Quotenansichten mit vorhandenen Metadaten bedienen | Häufigste zwei SQL-Muster im Produktionsfenster |
| 4 | Löschfristen bedienen, Bereinigung zusammenfassen | 139 Quittungen für `retention.history` in knapp drei Minuten |
| 5 | Quittungen ohne nutzbare Wiederholungs-ID einsparen | Rund 1.395 MiB einschließlich Indizes im Messfenster. `180d5e810` setzt die Einsparung für neue interne Befehle auf `main` bereits um. |
| 6 | Portalmetadaten und autorisierte Textvorschau gezielt laden | 9.750 vollständige Eventzeilen allein für einen der drei beobachteten Abfragetypen |
| 7 | Aktualisierungen an betroffene Streams und Indizes weiterreichen | Auch rein flüchtige Änderungen können über die gesamte Flotte Arbeit auslösen |
| 8 | Wiederholte Beobachtungen von Hosts und Providern bündeln | Abhängig von temporären Hosts, aktiven Konten und tatsächlich veränderten Beobachtungen |
| 9 | Doppelt gespeicherte Daten und Altbestand abbauen | Suchsegmente und Teile der Auth-Projektion sind ableitbar. Drei historische Tabellen erzeugten im beobachteten Zählerbestand keine Handleroperationen |

## Grundlage und Reichweite

Der Produktionscheckout stand im Hauptmessfenster auf `a8322c3e3`. Die API lief seit 15:52:17 MEZ im selben Container, dessen Image-ID mit `6d6df14b855a` begann. Ein Git-Revisionslabel am Image fehlte. Wir unterscheiden daher die gemessene Containerinstanz vom Commit des Produktionscheckouts. Drei Subagents untersuchten die Aufrufer im Code, anschließend arbeitete für jeden der neun Einträge ein weiterer Subagent einen Lösungsvorschlag aus. Die Lösungsprüfung bezog sich auf `e82ddb8f6`. Das statische Tabelleninventar wurde auf `03144dffe` erzeugt. Bei der Kontrollabfrage um 15:30 UTC stand der Produktionscheckout weiterhin auf `a8322c3e3`, mit unveränderter API-Startzeit. Parallel zu dieser Analyse entstanden auf `main` unter anderem `bbaeb0f48` für die Watchdog-Historie sowie `180d5e810` für interne Quittungen und `1475adb22` für den Aufbau der RAM-Tabellenindizes. Ihre Umsetzung und die noch ausstehenden Nachweise sind in den Einträgen 2, 4, 5 und 7 berücksichtigt. Der getrennte Entwicklungsbericht nennt die zugehörigen Commits. [Änderungen des parallelen Arbeitsstrangs](db-write-diet.md)

Die Produktionsabfragen lasen ausschließlich Metadaten, Zähler und aggregierte Klassifizierungen. Auf `biest.eulie.de` lief ein synthetischer Worker-Versuch im Arbeitsspeicher. Es wurden für diese Untersuchung keine Produktivdaten verändert, keine Lastagenten auf Produktion erzeugt und keine Services neu gestartet. Das System bediente reguläre Flottenarbeit einschließlich dieser Untersuchung. Die frühere Grenze bei vier bis fünf Agenten und eine Überlast des ganzen Hosts wurden hier nicht reproduziert. Eine Stichprobe ergab 32 Datenbankzeilen mit Sitzungsstatus `active`. Das ist keine Zählung gleichzeitig rechnender oder nachweislich verbundener Agenten.

### Zwei aufeinanderfolgende Produktionsfenster

Am 3. Dezember 2026, Zeiten in UTC. Die CPU-Werte sind Differenzen von `cpu.stat/usage_usec` der jeweiligen Container-cgroup geteilt durch verstrichene Zeit, 100 % entsprechen einem Kern. SQL-Zahlen sind Differenzen der kumulativen MySQL-8.4.13-Zähler. Die Abfragen für die einzelnen Messgrößen liefen kurz nacheinander. Angaben an den Fenstergrenzen haben entsprechend eine kleine zeitliche Unschärfe.

| Messwert | 15:02:32–15:03:59 | 15:03:59–15:05:30 | Gesamt |
|---|---:|---:|---:|
| Dauer am Beobachter, Sekunden | 86,78 | 91,09 | 177,87 |
| API / MySQL, % eines Kerns | 94,0 / 4,5 | 92,0 / 3,8 | 92,9 / 4,1 |
| Serverweit `Questions` | 2.911 | 2.830 | 5.741 |
| Statements der ausgewählten Digests mit Standardschema `codex_auth` | 2.430 | 2.367 | 4.797 |
| `SELECT fqdn FROM hosts WHERE id = ?` | 858 | 840 | 1.698 |
| `SELECT body FROM auth_payloads WHERE id = ?` | 397 | 420 | 817 |
| Kurze Notice- / Event-Payload-Batches | 71 / 71 | 65 / 65 | 136 / 136 |
| Vollständige Event-Batches nach IDs | 68 | 62 | 130 |
| Vier Indexabfragen für Receipt-Fristen, **je Muster** | 67 | 65 | 132 |
| Auswahl interner fälliger Receipts mit `FOR UPDATE` | 67 | 65 | 132 |
| `COMMIT` im Digest | 140 | 144 | 284 |
| InnoDB gelesene / eingefügte / aktualisierte / gelöschte Zeilen | 16.090 / 155 / 501 / 159 | 16.878 / 163 / 443 / 182 | 32.968 / 318 / 944 / 341 |
| InnoDB `data_fsyncs` / Redo-Bytes | 1.096 / 1.411.072 | 1.070 / 1.124.864 | 2.166 / 2.535.936 |
| Zusätzliche InnoDB-Zeilensperrwartefälle | 0 | 0 | 0 |

Quellen waren `events_statements_summary_by_digest`, `table_io_waits_summary_by_table` und `global_status`. Die Digest-Auswahl umfasste SELECT, INSERT, UPDATE, DELETE, REPLACE, WITH, SET sowie Transaktionsbeginn und COMMIT. Der Zuwachs des Zählers verlorener Digests war null. Die globale Zahl `Questions` umfasst weitere Kommandos und Messzugriffe. Einige einmalige Bestandsabfragen im ersten Fenster hatten ebenfalls `codex_auth` als Standardschema. So entfielen 0,43 s aufsummierte Digest-Laufzeit auf unsere Stichprobe der letzten 1.500 Quittungen. Sie gehört nicht zur Last der Anwendung. Die oben einzeln ausgewiesenen wiederkehrenden Aufrufer sind anhand ihrer SQL-Form getrennt. MySQL-Zeit umfasst Wartezeit und taugt nicht als CPU-Profil. Der damals konfigurierte Buffer Pool hatte 128 MiB. Aus dieser Größe allein lässt sich der beobachtete Node-Verbrauch nicht erklären.

### Was tatsächlich geändert wurde

`performance_schema` zählte diese Tabellenoperationen im Hauptfenster. Es sind Handleroperationen. Beispielsweise kann ein Upsert einen Insert-Versuch und ein Update ergeben. Sie sind von SQL-Aufrufen, Transaktionen, erfolgreichen Geschäftsvorgängen und physischen Plattenschreibvorgängen zu unterscheiden.

| Tabelle | Insert | Update | Delete | Einordnung |
|---|---:|---:|---:|---|
| `control_plane_command_receipts` | 281 | 307 | 332 | Reservierung, Ergebnis, Ablauf bzw. Bereinigung |
| `control_plane_owner` | 0 | 281 | 0 | Fortschreiben der dauerhaften Owner-Sequenz |
| `versions` | 128 | 126 | 0 | Gemeinsame Tabelle für Einstellungen und Fortschrittswerte, keine sichere Zuordnung aller Aufrufe zu einem Schlüssel |
| `agent_bus_messages` | 3 | 65 | 0 | Zustände von Nachrichten und Zustellung |
| `agent_watchdogs` | 2 | 52 | 0 | Auf diesem Produktionsstand noch dauerhafte Fortschrittsmeldungen |
| `agent_work_states` | 0 | 34 | 0 | Unter anderem Abgleich mit dem Supervisor |
| `agent_sessions` | 0 | 17 | 0 | Kein Insert je WS-Ping |
| `agent_scope_events` / `agent_scopes` | 14 / 0 | 0 / 14 | 0 / 0 | Historieneintrag und Raumsequenz |
| `hosts` | 0 | 7 | 0 | Die 1.698 SQL-Abfragen nach Hostnamen sind ein anderer Pfad |

Die über `created_at` begrenzte Gruppierung der 285 nach ihrem gespeicherten Zeitstempel neu angelegten Quittungen ergab unter anderem 139 für `retention.history`, 52 für `watchdog.activity`, 34 für `supervisor.reconcile`, neun für `messaging.ack`, sieben für `session.attachment.close` und fünf für `host.auth_usage`. Die ersten drei erklären zusammen 225 von 285 Quittungen (78,9 %). Insgesamt hatten 265 die Replay-Klasse `internal` und 20 `external`. Die 281 Insert-Handleroperationen oben und die 285 nach Entstehungszeit gezählten Zeilen sind verschiedene Messgrößen. Ihre Grenzen wurden getrennt abgelesen. Dieses Verhältnis gilt für die Befehlsarten in diesem Fenster. Auch innerhalb einer Befehlsart können Änderungen mit unterschiedlichen Garantien vorkommen.

Zum Vergleich zeigte der laufende Tabellenzählerbestand später 2,83 Mio. Receipt-Inserts, 2,85 Mio. Updates und 2,40 Mio. Deletes, rund 986.000 Watchdog-Updates, 509.000 Work-State-Updates und 1,44 Mrd. Fetch-Operationen an `agent_watchdogs`. Die MySQL-Uptime lag bei rund 15,2 Tagen. Diese Summen umfassen mehrere Softwarestände und können durch frühere Statistikresets begrenzt sein. Sie eignen sich zum Auffinden der historischen Arbeit, nicht zur Zuschreibung an die aktuelle Version.

## 1. Scope-Historie vom Kaltstart lösen

**Befund.** Beim Eintritt, Austritt oder einer sichtbaren Änderung der Mitgliedschaft aktualisiert der Owner die Mitgliedszeile, erhöht die Raumsequenz und schreibt ein verschlüsseltes Ereignis. Eine Sitzung kann mehreren Räumen angehören. Bei einem geänderten Ressourcenanspruch entsteht ebenfalls ein Eintrag. Neue Ereignisse, die als bereits zugestellt gelten, schreibt der laufende Owner nur in SQL. Die Bereinigung der Scope-Historie sucht ihre Kandidaten dagegen in der RAM-Ansicht. Beim nächsten Start lädt der Owner sämtliche historischen Zeilen in diese Ansicht. Daher kann die laufende Bereinigung neu angelegte, bereits zugestellte Zeilen bis zum Neustart übersehen. Eine geschützte Sitzung oder ein offener Anspruch kann die Bereinigung zusätzlich und zu Recht verhindern. [Mitgliedschaft und Sequenz](../../api/src/control-plane/state/coordination.ts#L119) · [Anspruchsverlauf](../../api/src/control-plane/state/resource-claims.ts#L148) · [Kandidatenauswahl](../../api/src/services/server-retention/index.ts#L645) · [Schutzprüfung](../../api/src/services/server-retention/ram.ts#L43)

**Betriebsfolge.** Der Bootpfad übergibt die Standardgrenzen. Für `agentScopeEvents` gibt es kein SQL-Prädikat, die Abfrage lädt bis `rowsPerTable + 1` und wirft darüber einen Fehler. Die weiteren Grenzen liegen bei 500.000 Metadatenzeilen insgesamt und 256 MiB geschätzter Metadaten. Die 96.359 Einträge wurden mit einem auf 100.001 begrenzten, abdeckenden Indexzugriff gezählt. `information_schema.TABLE_ROWS` hatte zuvor nur 89.267 geschätzt. Die aktuelle Zeilenzahl ist der geeignete Frühindikator. Aus den 14 Inserts des kurzen Hauptfensters lässt sich kein verlässliches Ausfalldatum berechnen. [Produktiver Aufruf](../../api/src/control-plane/bootstrap.ts#L145) · [Tabellenfilter](../../api/src/control-plane/state/catalog.ts#L433) · [Laden und Abbruch](../../api/src/control-plane/state/hydrate.ts#L99) · [Grenzen](../../api/src/control-plane/state/store.ts#L26)

**Lösungsvorschlag.** Die unveränderte Historie bleibt per Raum-ID, Sequenz und bestehender Ereignis-ID aus SQL lesbar. Für den Start reichen aktuelle Bindungen, geschützte Ansprüche und die noch auszuliefernden Legacy-Ereignisse. Letztere mit stabiler Sortierung in begrenzten Seiten nachladen, auch wenn sie selbst die bisherige RAM-Grenze überschreiten. Die Retention sucht abgelaufene Zeilen im kalten Bestand über ein Zeit-/ID-Lesezeichen. Vor jeder Änderung prüft der zentrale Owner noch einmal offene Arbeit, frühere Mitgliedsbezüge, aktive bzw. geschützte Sitzungen, Adressen und Claims. Fällt ein Schutz weg, weckt das den passenden Raum wieder. Die bestehenden Schlüssel `(scope_id, sequence)`, `(scope_id, actor, request_id)` und `id` tragen Verlauf und Deduplizierung. Die Raumchat-Ansicht sortiert denselben Bestand nach `(created_at, id)`. Für diese Ansicht kommt zusätzlich `(scope_id, created_at, id)` infrage. Welche Indexreihenfolge für Zustellstatus und Aufbewahrung wirtschaftlich ist, lässt sich an realistischen Beständen per Abfrageplan entscheiden. Die gegenwärtige Mitgliedschaft kann der Owner beim authentifizierten Reconnect rekonstruieren. Bereits beobachtete Ein-/Austritte und referenzierbare Ereignis-IDs haben einen eigenen Produktwert. [Öffentlicher Verlauf](../../api/src/services/agent-coordination/index.ts#L541) · [Kompatibilität für Raumchat](../../api/src/services/agent-room-chat/index.ts#L806)

**Einführung und Abnahme.** Zuerst eine kompatible Lesefassung mit begrenzter Hydration und schutzbewusster SQL-Retention prüfen. Sie muss auch einen bereits übergroßen Bestand ohne vorherige Löschung starten können. Testfälle mit 99.999, 100.000, 100.001 und einer Million historischen Zeilen, separat mit über 100.000 offenen Legacy-Lieferungen. Prüfen, dass ein konsumiertes Ereignis den Startspeicher nicht weiter vergrößert, beide Cursor-Richtungen und Antworten auf alte IDs funktionieren und die nächste Bereinigung neue Zeilen auch ohne Neustart erreicht. Beim Rechteentzug zwischen Lesen und Rückgabe müssen Inhalte gesperrt bleiben. Bei derselben Kaltstartprobe die korrelierten Abfragen für die letzten Git-Mergeanfragen und Projekt-Ereignisse getrennt erfassen. Sie zählen je Kandidat neuere Geschwister. Das SQL ist belegt, sein Zeitanteil wurde im laufenden Produktionsfenster nicht gemessen. [Git-Hydration](../../api/src/control-plane/state/catalog.ts#L438) · [Projekt-Hydration](../../api/src/control-plane/state/hydrate.ts#L195)

## 2. Quota-Worker und zeitgesteuerte Arbeit nach Betroffenheit auswählen

**Befund.** Der Worker erzeugt aus Tabellenrevisionen und dem globalen Presence-Zähler einen gemeinsamen Schlüsselstand für alle aktiven, gebundenen Sitzungen. Bei einer einzigen relevanten Änderung werden alle erneut fällig. `createOwnerWorker` prüft bei jedem erfolgreichen `observed`-Ergebnis die ganze Auswahl dreimal neu. Jedes Mal entstehen unter anderem Mengen von Schlüsseln und serialisierte Tokens. Weitere Kosten für die eigentliche Quotenentscheidung kommen hinzu. Solange die Revision konstant bleibt, ergeben sich einschließlich Initialauswahl exakt `N × (1 + 3N)` Kandidatenbesuche. [Quota-Auswahl](../../api/src/ops/quota-worker.ts#L58) · [Wiederholte Auswahl](../../api/src/ops/owner-worker.ts#L38) · [Globale Presence-Revision](../../api/src/ops/owner-composition.ts#L102)

| Berechtigte Sitzungen | Handleraufrufe | Vollständige Auswahlen | Besuchte Kandidaten |
|---:|---:|---:|---:|
| 5 | 5 | 16 | 80 |
| 20 | 20 | 61 | 1.220 |
| 100 | 100 | 301 | 30.100 |
| 200 | 200 | 601 | 120.200 |
| 500 | 500 | 1.501 | 750.500 |

Der Versuch auf `biest.eulie.de` rief den echten `startQuotaWorker` auf. Eine feste Sitzungsmenge, ein stabiler Owner-Snapshot, eine im Speicher abgearbeitete Deadline-Warteschlange und ein Handler mit `{observed:true}` isolierten die Auswahl. Gemessen wurden Auswahlbesuche und Handleraufrufe. Die Tabelle enthält weder simulierte MySQL-Operationen noch hochgerechnete Produktionslatenzen. Alle 500 Aufträge wurden im größten Fall tatsächlich abgearbeitet.

**Versionsunterschiede.** Im Hauptfenster enthielt `a8322c3e3` bereits eine Korrektur quadratischer Watchdog-Suchen. `e82ddb8f6` bündelt pro Eingangsänderung den identischen globalen Schedule-/Watchdog-Tick. `29acf45cb` legt gewöhnlichen Fortschritt im Owner-RAM ab und verwendet beim Wiederanlauf einen konservativen Ausgangszeitpunkt für Erinnerungen. `03144dffe` drosselt zusätzlich die gewöhnliche Wrapper-Meldung je Sitzung. Fehler, Quotenstopp und Recovery haben andere Garantien. Diese Änderungen entstanden parallel zu diesem Bericht. In `bbaeb0f48` kam eine kleinere Startmenge für beendete Watchdogs hinzu. Sie bleiben im RAM, solange etwa ein unvollendeter Lauf, ein Arbeitszustand, ein offener Quotenstopp, eine aktive Sitzung oder ein weiter benötigter Zeitplan darauf verweist. Auch die Indexnutzung der Bootabfrage wurde überarbeitet. Der im Versuch gemessene Quota-Auswahlpfad bestand beim Gegencheck auf `e21080135` weiter. [Schedule-Auswahl](../../api/src/ops/schedule-obligations.ts#L107) · [Fortschritt im RAM](../../api/src/control-plane/progress.ts#L32) · [Watchdog-Wrapper](../../wrappers/cxx/internal/schedulewatch/watch.go) · [Watchdog-Arbeitsmenge](../../api/src/control-plane/state/working-history.ts#L21) · [Migration 0169](../../api/src/db/migrations/0169_watchdog_history_retention.sql)

**Lösungsvorschlag.** Je Owner-Epoche einen Index von Konto und Engine auf die berechtigten Sitzungen aufbauen. Eine umgebundene Sitzung weckt sich selbst, ein Kontoreset nur die Empfänger des betroffenen Kontos. Eine Änderung am Master-Switch darf alle Empfänger der betroffenen Engine erreichen. Die vorhandene Deadline-Warteschlange kann Schlüssel, Eingangsrevision und Fälligkeit tragen. Ein begrenzter, serieller Durchlauf verarbeitet fällige Schlüssel. Vor Entscheidung und Zustellung Bindung, Rechte, Quotenfenster und Gültigkeit erneut prüfen. Ein älterer Handler, der nach einer zwischenzeitlichen Neubindung zurückkehrt, darf den Nachfolger weder löschen noch neu terminieren. Der Owner rekonstruiert die Warteschlange beim Start. Die dauerhafte ID einer tatsächlich zugestellten Warnung bleibt unabhängig von der Owner-Epoche. [Deadline-Warteschlange](../../api/src/control-plane/deadlines.ts#L25) · [Warnung und Deduplizierung](../../api/src/ops/owner-provider-maintenance.ts#L91)

**Abnahme.** Die obige Reihe mit identischem Ergebnis je Sitzung wiederholen. Eine einzige geänderte Sitzung soll nur einen Kandidaten aktivieren. Bei einer Kontoänderung soll die Arbeit mit den betroffenen Empfängern wachsen. Tausend fachfremde Einstellungen oder bloße Bestätigungen einer unveränderten Verbindung dürfen keinen Quota-Handler wecken. Auch bei gleichzeitigem Retry, Owner-Verlust, Reset, Sperre oder Wechsel des betroffenen Kontos müssen Fristen eingehalten und Warnungen genau nach dem bisherigen Vertrag zugestellt werden.

## 3. Kontowahl und Quotenprognose aus einem gemeinsamen Metadatenstand bedienen

**Befund.** Im Hauptfenster entfielen 9,55 Abfragen/s auf einzelne Hostnamen und 4,59/s auf einzelne verschlüsselte Auth-Bodies. Mehrere Aufrufer teilen dieselben Digests. Ein konkreter Multiplikator sitzt in `AccountSwitchService.scopes`. Die Methode fragt jeden unterschiedlichen Host einer Engine einzeln und seriell per SQL ab. Sowohl `expireRequests` als auch `rebalance` bauen diese Gruppierung auf. Auf dem vollständigen Auswertungspfad mit Live-Switch sind das zweimal `H` Einzelabfragen für `H` belegte Hosts. 100 Sitzungen auf einem Host führen hier zu zwei, 100 beteiligte Hosts zu 200 Hostabfragen je Durchlauf. Bei der Aufbereitung von Lease-Gruppen werden bestehende Arrays zudem wiederholt kopiert. [Scope-Gruppierung](../../api/src/services/account-switch.ts#L1351) · [Policy-Eingänge](../../api/src/ops/account-policy-worker.ts#L29)

`pool()` verwendet eine Kontoauflistung, die für passende Accounts auch den Head-Body liest und entschlüsselt. Erfolgreiches `/auth` mit Kontobindung bereitet die Poolansicht auch bei nur einem Konto auf. Quotenberatung und `quota_get` können weitere Ansichten anfordern. Für die Quotenprognose liest der Worker pro aktivem Codex-/Claude-Konto die Änderungen aus sieben Tagen und einen Vorgänger. Im Hauptfenster untersuchten neun Claude-Verlaufsabfragen 5.343 Zeilen, drei Codex-Abfragen weitere 1.638. Der Worker besitzt bereits einen Cache für die fertige Prognose. Für neue Berechnungen ist die Zeitreihe weiterhin eine SQL-Quelle. [Kontoliste](../../api/src/services/provider-accounts.ts#L641) · [Pool](../../api/src/services/account-switch.ts#L422) · [Auth-Antwort](../../api/src/routes/auth/index.ts#L549) · [Quotenpfad](../../api/src/routes/quota.ts#L101) · [Zeitreihenabfragen](../../api/src/services/quota-pace/inputs.ts#L102) · [Taktung](../../api/src/ops/quota-pace-worker.ts#L68)

**Lösungsvorschlag.** Die Policy kann direkt mit Host-IDs entscheiden. Nur Ausgabeansichten lösen sie über `snapshot.hosts` zu FQDNs auf. Lease-Gruppen einmal in linearer Zeit bilden und nach einer Zustandsänderung die betroffenen Gruppen neu bewerten. Eine kleine Metadatenprojektion je Engine und Konto versorgt Policy, Auth-Ansicht und Quotenberatung. Für Legacy-Heads fehlende Angaben zu Identität, Plan, Verifikation und Ablauf einmal je Payload-ID und Generation aus dem verifizierten Format gewinnen. Wechsel des Heads verwirft veraltete Auswertungen. Allgemeine Ansichten sollen weder Tokens laden noch entschlüsselte Tokenwerte behalten. Ein Abschalten der Entschlüsselung ohne Ersatz der bisher daraus gewonnenen Metadaten würde Entscheidungen verändern.

Für die Pace-Berechnung die benötigten Änderungswerte und je einen Anker beim Start einmal laden, danach bestätigte neue Werte, Rückdatierungen, ablaufende Zeitfenster und Retention gezielt verarbeiten. Historische Quoten lassen sich aus einem aktuellen Prozentwert nicht rekonstruieren. Die originalen, relevanten Änderungszeitpunkte bleiben erhalten. Groks Abrechnungsperiode, Kimis verfügbare Messwerte, Claudes Zugriffsbeschränkungen, Codex-Fenster, Engine-Sperren und verifizierte Switch-Modi gelten weiter. Ein Communicator kennt seine lokalen Leases. Der serverweite Pool hat die nötige Sicht auf alle belegten Hosts.

**Einführung und Abnahme.** Erst die FQDN-Auflösung umstellen. Anschließend die neue Kontoprojektion im Schatten mit der bisherigen Entscheidung vergleichen, ohne zusätzliche Provideranfrage. Für eine unveränderte, warme Policy-Auswertung lautet das Ziel null Hostnamen-SELECTs, null reine Darstellungs-Body-SELECTs und null erneute Siebentages-Scans. Die explizite Ausgabe oder Verifikation eines Credentials gesondert messen. Mit 1/100/300 Leases, einem und vielen Hosts, mehreren Konten, fehlendem Legacy-Metadatum, Head-Wechsel während der Abfrage und abgelaufenem Proof müssen Zuteilung, Veto und Sichtbarkeit für alle vier Engines übereinstimmen.

## 4. Fällige Retention bündeln und fachliche Benachrichtigungen einschränken

**Befund.** In den 177,87 Sekunden liefen 132 Suchen nach fälligen internen Quittungen und je 132 der vier Indexabfragen für den vergangenen und den nächsten Zeitpunkt beider Receipt-Klassen. Hinzu kamen 15 Kandidatensuchen für die andere Klasse. Die 132 internen Suchen untersuchten insgesamt 338 Zeilen. Der Aufwand entsteht wesentlich durch wiederholte kleine Chargen samt Transaktion. Der jetzige Code verwendet bereits geeignete Indexvorgaben und ein Limit von 100 Primärdatensätzen. Nach jeder positiven Charge gibt es frühestens nach einer Sekunde eine weitere. Eine leere, durch Schutzbedingungen blockierte Charge kann bis zu einer Eingangsänderung ruhen. Es läuft also kein pauschaler Sekundenpoll für alle Agenten. [Klassifizierung und Zeitabfragen](../../api/src/services/server-retention/cold.ts#L60) · [Kandidatenauswahl](../../api/src/services/server-retention/cold.ts#L149) · [Wiedervorlage](../../api/src/services/server-retention/deadlines.ts#L156)

Ein erfolgreicher Sweep schreibt den Laufstatus in `versions`. Bei Änderungen verschickt der Owner sechs Benachrichtigungen zu Messaging, Portal, Räumen, Konferenzen, Daemon und Chatty. Auch das reine Löschen alter Quittungen betritt diesen Pfad und kann UI-Abfragen auslösen. Die vier Clock-Digests und das gezeigte Muster der Kandidatenauswahl lassen sich dem Retentionscode zuordnen. Aus dem SQL-Muster für `versions` allein wäre eine Zuordnung jedes Schreibvorgangs zu diesem Dienst unbegründet. [Ausführung, Status und Ereignisse](../../api/src/services/server-retention/owner.ts#L325) · [Frontend-Invalidierungen](../../frontend/src/lib/ws/events.ts#L87)

**Stand auf `main`.** `180d5e810` unterbindet das Entstehen neuer interner Quittungen. Alte interne Zeilen verursachen bis zum Ablauf weiterhin Bereinigung. Die schrittweise Bereinigung des Altbestands und die passenden fachlichen Benachrichtigungen bleiben getrennte Aufgaben. Der im Messfenster beobachtete Sekundenabstand ist keine Prognose für einen ausgerollten und abgebauten Bestand.

**Lösungsvorschlag.** Je Receipt-Klasse eine begrenzte, nach Fälligkeit indizierte Vorschauseite aus Zeit und Primärschlüssel im Owner halten. Bei ihrem Ablauf überprüft ein kurzer Batch erneut Alter, Zustand und aktuelle Schutzbedingungen und gibt zwischen Batches die Verarbeitung an Nutzerarbeit zurück. Eine Folgeseite ist erst bei Verbrauch, Policy-/Epochenwechsel oder passenden rückdatierten Daten nötig. Noch geschützte IDs werden bei tatsächlicher Schutzfreigabe erneut vorgemerkt. Offene Outbox, ungewisse/exekutierende Aktionen und Bus-/Portallieferungen einschließlich Claim-IDs bleiben geschützt. Gleiche Zeitstempel brauchen einen eindeutigen Folgeschlüssel. Aktuelle Fristen sind sieben Tage für löschbare interne Quittungen und vierzehn Tage für die Ergebnisverfügbarkeit externer bzw. früherer Quittungen. Die Identität eines abgeschlossenen externen Befehls bleibt danach erhalten. [Schutzprüfung vor DML](../../api/src/services/server-retention/cold.ts#L160) · [Fristen](../../api/src/services/server-retention/policy.ts#L16)

Explizit gestartete und fortsetzbare Löschläufe brauchen belastbare Fortschritts- und Abschlussdaten. Für automatische Einzelchargen reichen Betriebsmetriken oder ein gröberer Checkpoint, soweit die vorhandene Anzeige dies zulässt. Ein Receipt-Sweep soll nur die Retentionsansicht aktualisieren. Fachliche Topics erst bei Änderungen der zugehörigen Objekte versenden.

**Abnahme.** Dieselben Daten mit fälligen, künftigen und noch geschützten IDs, gleichen Zeitstempeln und gemischten zugelassenen Datumsformaten auf beiden Pfaden auswerten. Identische Löschmenge, Ergebnisverfalls- und Replay-Semantik auch nach Abbruch vor bzw. nach Commit. Im warmen Fall soll das wiederholte Quartett von Fristabfragen je kleiner Charge entfallen. Ein reiner Receipt-Sweep soll null fachfremde WebSocket-Invalidierungen auslösen. Zusätzlich Batchgröße und p95-Wartezeit für Bedienbefehle bei bestehendem Rückstand messen.

## 5. Dauerhafte Quittungen auf Vorgänge mit Replay-Bedarf beschränken

**Befund.** Auf dem gemessenen Produktionsstand reserviert der Executor für eine dauerhafte Owner-Mutation vor der Domänenänderung eine Quittung. Das erste SQL schreibt einen verschlüsselten Nullwert. Ein zweites SQL ersetzt ihn durch das verschlüsselte Ergebnis. Anschließend wird die zentrale dauerhafte Sequenz mit Epochen- und Vorgängerprüfung fortgeschrieben. Zusätzliche Outbox-Einträge hängen vom konkreten Vorgang ab. Der flüchtige Pfad mit leerer Outbox existiert bereits. Bei intern generierter frischer UUID hat der ursprüngliche Aufrufer regelmäßig keinen Schlüssel, unter dem er das frühere Ergebnis noch einmal anfordern könnte. Die Replay-Klasse bezeichnet hier die Herkunft der Befehls-ID. Die Fachoperation kann dabei sehr wohl dauerhafte Daten oder einen Versandauftrag erzeugen. [Interne IDs und Owner-Mutationen](../../api/src/control-plane/state/runtime.ts#L249) · [Executor](../../api/src/control-plane/commands.ts#L244) · [Reservierung, Ergebnis und Sequenz](../../api/src/control-plane/persistence.ts#L86)

Die Tabellenschätzung lag bei rund 1,59 Mio. Zeilen und 1.395,4 MiB einschließlich Indizes, rund 72 % der geschätzten 1.940 MiB für das Anwendungsschema. Probleme lassen sich verringern, ohne die Idempotenz für angenommene Agentenarbeit zu opfern.

| Art des Vorgangs | Geeigneter Zustand | Was ein Wiederanlauf leisten muss |
|---|---|---|
| Gleiche Beobachtung, unverbindlicher Check, rekonstruierbarer Fortschritt | Volatiler Owner- oder Communicator-Zustand, soweit der jeweilige Pfad das erlaubt | Neuen Verbindungsnachweis oder neue Beobachtung akzeptieren |
| Interne Mutation mit frischer, für einen Aufrufer nicht wiederholbarer UUID | Domänen-DML, mögliche Outbox mit eigener ID und Owner-Sequenz atomar speichern. Die Quittung zur internen Befehls-ID kann entfallen | Aus Domänenzustand und offenen Outbox-Einträgen weiterarbeiten |
| Auftrag mit stabiler Aufrufer-ID oder vorbereitete Aktion | Dauerhafte Quittung und Ergebnis bzw. Tombstone. Für den Versand kommen fachlicher Zustand und Outbox hinzu | Konflikt bei anderer Nutzlast erkennen, bereits angenommenen Auftrag wiederfinden und Wirkung nach bisherigem Vertrag zustellen |

**Lösung und inzwischen erreichter Stand.** `180d5e810` setzt den Vorschlag auf `main` bereits um. Der zentrale Konstruktor vergibt `internal` ausschließlich bei frischer serverseitiger UUID. Eine vorbereitete Aktion oder explizite Mutations-ID ergibt `external`. Die Persistenz überspringt bei internen Aufträgen die beiden Receipt-DML und ihre Ergebnisverschlüsselung. Der Executor sammelt auch während des Domänen-SQL erzeugte Outbox-Effekte. Sie werden mit eigener ID dauerhaft in derselben Transaktion gespeichert. Bei einem ungewissen Commit verliert der bisherige Owner seine Berechtigung. Externe Requests behalten Autorisierungsprüfung, Nutzlastkonflikt und den Vertrag für abgelaufene Ergebnisse. Der Communicator kann einen solchen Request mit derselben ID nachfragen. Der Produktionsstand der Messfenster lag vor dieser Änderung. [ID-Vergabe](../../api/src/control-plane/state/runtime.ts#L254) · [Spät erzeugte Effekte](../../api/src/control-plane/commands.ts#L272) · [Quittung, Outbox und Sequenz](../../api/src/control-plane/persistence.ts#L124) · [Wiederaufnahme der Outbox](../../api/src/control-plane/outbox.ts#L34)

**Erwarteter Effekt.** Bei gleicher Zusammensetzung wie in der Stichprobe würden 265 interne Aufträge keine neue Quittung mehr erzeugen. Das entspricht auf dem zuvor beobachteten Reservierungs-/Aktualisierungspfad rechnerisch 530 Receipt-DML. Es ist eine Szenariorechnung aus den 285 neu entstandenen Zeilen und keine Vorher-Nachher-Messung am ausgerollten Code. Seltener gestartete Retentionsläufe aus Eintrag 4 ändern diese Eingangsmenge. Beide Einsparungen dürfen nicht addiert werden.

**Abnahme.** Einen tatsächlich internen Auftrag mit spät im Domänen-SQL erzeugtem Outbox-Effekt und verlorenem Commit-ACK gegen MySQL ausführen. Nach dem Wechsel zur nächsten Owner-Epoche dieselbe dauerhafte Wirkung, eine vorhandene Outbox-ID und null interne Receipt-DML nachweisen. Externe IDs mit gleicher und abweichender Nutzlast, abgelaufenes Ergebnis und entzogene Rechte daneben prüfen. Vorhandene interne Quittungen können über die bisherige Siebentagesfrist auslaufen. Frei werdender InnoDB-Platz und die physische Dateigröße sind getrennte Größen. Die neue DML-Rate und das Abklingen der alten Retentionslast bedürfen einer eigenen Messung nach Auslieferung.

## 6. Für Topologie und Aktivität nur die benötigten Felder lesen

**Befund.** Der produktive Portalpfad kann bis zu drei SQL-Batches mit Bodies für offene Prompts, Notices und Attention-Ereignisse laden. Wechselt währenddessen die Identität des globalen Owner-Snapshots, beginnt die vollständige Liste erneut, auch wenn ihre Sitzungen und Berechtigungen identisch geblieben sind. Die Topologie ruft diese Liste auf und verwendet daraus nur ausgewählte Metadaten. Die Raumaktivität des Companion benötigt im Kern die aktuell arbeitenden Sitzungen. Bei aktiven Räumen und berechtigtem Leser erneuert der gemeinsame Tick alle vier Sekunden, zusätzlich zu Änderungen. Das ergibt als isoliertes Rechenbeispiel 900 Ticks/h und bei drei erforderlichen Body-Batches bis zu 2.700 Abfragen/h vor Wiederholungen. Der Timer wird unter Lesern geteilt. [Portal einschließlich Wiederholung](../../api/src/services/agent-portal/owned.ts#L1481) · [Topologie](../../api/src/services/topology/service.ts#L66) · [Raumaktivität](../../api/src/routes/companion/index.ts#L125) · [Gemeinsamer Tick](../../api/src/services/companion/live.ts#L397)

Daneben lädt die Übersicht für Agentenkarten ganze `agent_events`-Zeilen für mehrere Ereignisköpfe und Promptbezüge. In 130 Abfragen wurden 9.750 Zeilen untersucht und zurückgegeben, im Schnitt 75 pro Aufruf. Sowohl Web-Admin als auch Android verwenden entsprechende Vorschauen. Der Raumtick selbst führt diese Vollprojektion nicht aus. Die Nutzeranteile und die Zahl der durch Revisionen verursachten Wiederholungen lassen sich aus einem Digest nicht ablesen. [Companion-Vorschau](../../api/src/services/companion/summary.ts#L143) · [Admin-Aufrufer](../../api/src/routes/admin/agent-sessions/index.ts#L108) · [Companion-Aufrufer](../../api/src/routes/companion/index.ts#L318)

**Lösungsvorschlag.** Eine synchrone Metadatenansicht über Sitzungs-ID, Bindung und Aktivität versorgt Topologie und Raumanzeige. Nach einem Activity-Delta braucht der Server nur die betroffenen Räume neu zu bewerten. Für Agentenkarten zuerst den nach Vertrag sichtbaren Vorschautyp und die tatsächlich benötigten IDs bestimmen. Fehlende Inhalte in einem Batch je Typ laden. Die bestehende Originalhistorie und die individuellen Read-Cursor bleiben maßgeblich. Zeitgleiche identische Reads können sich einen Ladevorgang für unveränderliche Fragmente teilen. Autorisierung, Gerätesicht, native Bindung und Promptversion vor Ausgabe erneut prüfen. Eine nebenläufige Änderung invalidiert nur den betroffenen Ausschnitt. Bei anhaltendem Konflikt nach begrenztem Retry eine wiederholbare Antwort liefern. Entzogene Inhalte oder Namen dürfen dabei keinen anderen Nutzer erreichen.

**Abnahme.** Bei 200 Sitzungen, offenen Prompts/Notices und 0/1/5 Zuschauern null Body-SELECTs für Topologie und reine Raumaktivität. Bei identischen warmen Vorschau-IDs kein erneutes Lesen derselben Inhalte. Ein Wechsel der Vorschau, ein alter Read-Cursor, Rechteentzug während eines Reads, Retention und Daemon-Neubindung müssen weiterhin eine korrekte Antwort für Web und Android ergeben. Nebenläufige fachfremde Owner-Änderungen dürfen den sichtbaren Request nicht ohne Grenze verlängern.

## 7. Owner-Änderungen an die betroffenen Streams zustellen

**Befund im Produktionsstand.** Beim ersten Schreibzugriff auf eine betroffene Tabelle kopierte der Draft ihre Map. Die anschließende Materialisierung erstellte Zeilenansicht und Sekundärindizes erneut. `publish` benachrichtigt synchron alle registrierten Listener. Ein abonnierter Stream kann seine Eingabemengen aufbauen, bevor der Vergleich ergibt, dass seine Ausgabe gleich geblieben ist. Besonders teuer kann das je Relay mit vielen lokalen Adressen und wartenden Nachrichten werden. Auch eine flüchtige Aktivitätsmeldung kann diesen Pfad anstoßen. Keine zusätzliche SQL-Zeile und kein sichtbarer WebSocket-Frame schließen CPU-Kosten folglich nicht aus. [Tabellenansicht](../../api/src/control-plane/state/store.ts#L291) · [Draft und Materialisierung](../../api/src/control-plane/state/store.ts#L623) · [Publikation](../../api/src/control-plane/state/store.ts#L774) · [Stream-Eingänge](../../api/src/control-plane/streams/provider.ts#L250)

Der Communicator sendet seinen Transport-Heartbeat ungefähr alle 15 Sekunden je Verbindung. Moderne Receiver melden das Bedienbarkeits-Gate im normalen Loop bei einem Wechsel. Kommt eine Gate-Meldung an, kann ein frisches `observed_at` ein weiteres `connected:true` an die allgemeinen Presence-Abonnenten auslösen. Damit werden unter anderem Worker, Scope-Abgleich und Git-Zustand erneut geprüft. Bei gesperrtem Gate wird das Alter aus der letzten Beobachtung fortgeschrieben. Dieses Alter ist von Autorisierungsablauf, Generation und Zustellbereitschaft zu unterscheiden. Ein weiterer Pfad ist der 30-Sekunden-Abgleich bei offenem Receiver-Gate. Bei 300 solchen Receivern sind das modellhaft zehn Abgleiche pro Sekunde, verteilt auf die aktivierten Quellen. Die Peer-Claim-Prüfung sucht zuvor einen passenden Wiederholungsfall in der ganzen Nachrichten-Arbeitsmenge. [Heartbeat](../../wrappers/cxx/internal/communicator/server.go#L417) · [Gate und Claim-Fallback](../../wrappers/cxx/internal/agentbus/receiver.go#L655) · [Presence-Update](../../api/src/control-plane/presence.ts#L81) · [Gate-Alter](../../api/src/control-plane/streams/receiver.ts#L99) · [Claim-Replay](../../api/src/services/agent-messaging/owned-claim.ts#L229)

**Bereits auf `main`.** `1475adb22` stellt die Tabellenansichten auf Änderungen je Primärschlüssel um. `view()` und `seal()` verwenden dieselbe abgeleitete Ansicht. Neu angeordnet werden die betroffenen Index-Buckets. Eine flache Kopie der Zeilen-Map wächst weiterhin mit der Tabellengröße. Der Autor des Commits berichtet für 5.000 Watchdogs und 1.000 Befehle bei einem Update ohne Indexwechsel 26,1–26,4 ms zuvor und 0,50–1,06 ms danach je Befehl. Diese isolierten Zeiten wurden in der vorliegenden Analyse nicht erneut gemessen. Alle Listener werden weiter synchron aufgerufen. [Ableitung aus Änderungen](../../api/src/control-plane/state/store.ts#L338) · [Vergleich mit vollständigem Neuaufbau](../../api/test/unit/control-plane/draft-derive.test.ts)

**Verbleibender Lösungsvorschlag.** Die bereits vom Draft erfassten Primärschlüssel um die für Abonnenten relevanten geänderten Felder sowie alte und neue Indexwerte ergänzen. Diese Änderungen atomar mit dem neuen Snapshot veröffentlichen und nur interessierte Streams neu berechnen. Bei Umzug einer Bindung alte und neue Empfänger berücksichtigen. Autorisierungsentzug, Engine-Sperre und Eigentümerwechsel dürfen bewusst breit invalidieren. Zeitwert-Aktualisierung, semantischer Gate-Wechsel, echter Attach und Disconnect brauchen getrennte Signale. Für Claim-Replays eine begrenzte Menge mittels Lease-/Claim-ID und Zieladressindex nachschlagen. Langsame oder neu verbundene Empfänger erhalten weiter Snapshot oder Resync mit aktueller Generation. Die Zeitwiedervorlage kann entfallen, sobald eine fällige Zustellung auch ohne neues Ereignis zuverlässig geweckt wird. Bis dahin erfüllt der Fallback eine Aufgabe.

**Abnahme.** Bei 5/100/300 aktiven Sitzungen auf einem und vielen Hosts kopierte Zeilen, besuchte Streams, produzierte Frames, Bytes, CPU und p95 erfassen. Ein lokaler Aktivitätswechsel soll bei unveränderten Rechten nur den eigenen Stream, zuständige Relays und tatsächlich abonnierende Ansichten beschäftigen. Ein globaler Entzug muss jeden betroffenen Empfänger erreichen. Schattenvergleich von Inhalt, Frist und Berechtigung vor/nach Optimierung, einschließlich altem Receiver, Reconnect, Ablauf, langsamen Lesern und einem zwischendurch zurückgerollten Commit. Die Produktionsmessung liefert für diesen Eintrag bisher keinen Funktionsanteil an der CPU-Zeit.

## 8. Häufige Beobachtungen von dauerhaften Sicherheitsereignissen trennen

**Befund.** Permanente Hosts halten den gewöhnlichen Kontakt im produktiven Owner-RAM. Für temporäre Hosts führt das Vorhandensein von `expiresAt` bei authentifizierten Kontakten zu einem persistenten Checkpoint. Der Request verschiebt den Ablauf auf Kontaktzeit plus zwei Stunden, auf UTC-Sekunden gerundet. Das ist eine Sicherheitsentscheidung. Die fehlenden Sekunden nach einem Absturz lassen sich ohne bestätigte Quelle nicht nachträglich herleiten. Auth-Zähler je Host und Gateway-Nutzung je Schlüssel sammeln bereits Änderungen über 30 Sekunden. `hosts.api_calls > 0` dient zusätzlich als Beleg, dass ein registrierter Host das System benutzt hat. Früheres allgemeines MCP-Zugriffslogging und alte Token-Ingesttabellen wurden bereits per Migration entfernt. [Host-Kontakt](../../api/src/services/host-lifecycle.ts#L214) · [Host-Zähler](../../api/src/routes/auth/owner.ts#L22) · [Gateway-Zähler](../../api/src/services/gateway-key-usage.ts#L13) · [Prüfung der Provisionierung](../../api/src/ops/portal-obligations.ts#L73) · [MCP-Log-Migration](../../api/src/db/migrations/0092_remove_mcp_access_logs.sql) · [Token-Migration](../../api/src/db/migrations/0001_drop_token_usage.sql)

**Neustartrisiko bei permanenten Hosts.** Der Portalworker wird vor `app.listen` registriert. Die übergebene Schonfrist von 150 Sekunden bleibt bei der Auswahl der Inaktivitätsfristen ungenutzt. Nach einem Neustart ist die RAM-Kontaktliste leer. Ein kürzlich erreichbarer Host mit altem Datenbankkontakt kann bei aktivierter Inaktivitätsbereinigung vor dem Reconnect löschbar erscheinen. Die abschließende Prüfung arbeitet mit derselben zunächst leeren Kontaktliste. Auf `docker01.uggs.io` wurde für `inactivity_window_days` der Wert `0` gelesen. Dort war dieser Löschgrund ausgeschaltet. Ein tatsächlich verlorener Host wurde nicht beobachtet. [Startreihenfolge](../../api/src/server.ts#L190) · [Schonfrist](../../api/src/ops/agent-portal-worker.ts#L19) · [Inaktivitätsauswahl](../../api/src/ops/portal-obligations.ts#L67) · [Löschprüfung](../../api/src/services/host-lifecycle.ts#L107)

Ein weiterer Fall sind Claudes banked resets. Eine erneut als vollständig verwertbar gemeldete unveränderte Menge von `G` Grants verursacht eine Kontoaktualisierung und bis zu `G` Grant-Upserts. Die Anzeige verwendet Grant- und Beobachtungszeitpunkte, um unter anderem verschwundene Grants zu erkennen. Der Wrapper hat bereits eine stündliche Sperre je lokalem Konto. Mehrere Hosts können trotzdem dasselbe Konto beobachten. Im Hauptfenster gab es fünf `host.auth_usage`-Receipts. Unter den gruppierten Receipts war kein Eintrag für Banked-Reset-Reports oder temporäre Host-Checkpoints. Das sind Einsparungen für passende Einsatzprofile. [Speichern der Meldung](../../api/src/services/banked-resets/store.ts#L159) · [Semantik für verschwundene Grants](../../api/src/services/banked-resets/view.ts#L69) · [Wrapper-Taktung](../../wrappers/cxx/internal/claudequota/banked.go#L41)

**Lösungsvorschlag.** Für temporäre Hosts höchstens bereits vollständig gedeckte Mehrfachkontakte derselben UTC-Sekunde zusammenfassen. Die präzise Anzeige im RAM nachführen und vor Bestätigung jede tatsächlich neue Sicherheitsfrist zentral speichern. Falls millisekundengenaue historische Kontakte Teil eines vertraglichen Audits sind, müssen auch sie erhalten bleiben. Verspätete Communicator-Meldungen dürfen weder eine Sperre noch die tatsächliche Expiry aushebeln. Die bestehenden 30-Sekunden-Zähler können bestehen bleiben. Bei späterer Abschaffung eines Zählers erst den einmaligen Provisionierungsbeleg eigenständig abbilden.

Für die Inaktivitätsregel permanenter Hosts die Schonfrist ab tatsächlicher Empfangsbereitschaft sowohl bei der Kandidatenauswahl als auch bei der endgültigen Löschentscheidung auf allen Einstiegspfaden berücksichtigen. Eine kurze Frist allein schützt kürzlich aktive Hosts bei langem Verbindungsverlust nicht. Nur bestätigte Kontakte in begrenztem Abstand dauerhaft festhalten und bei Altwerten unbekannter Frische konservativ entscheiden. Eine exakte Historie bis zum letzten bestätigten Kontakt erfordert eine dementsprechend genaue, dauerhafte Buchung. Jeder Neustart als künstlicher Kontakt würde dagegen verwaiste Hosts bei häufigen Neustarts unbegrenzt am Leben halten.

Für Grants nur bei Änderung ihrer Mitgliedschaft oder fachlichen Felder einzelne Datensätze schreiben. Ein gemeinsamer Checkpoint der letzten vollständigen, berechtigten Meldung je Konto erhält die Beobachtungszeit unveränderter Grants. Beim Verschwinden den letzten gültigen Einzelzeitpunkt konservieren. Nicht verwertbare oder verspätete Meldungen dürfen die Menge nicht leeren. Ausgaben und Belege bleiben dauerhaft, rohe Grant-IDs verlassen den Host weiterhin nicht.

**Abnahme.** Kontakte in derselben bzw. der nächsten Sekunde, Restart nach ACK und Konkurrenz mit Rotation, Sperre oder Prune prüfen. Zusätzlich mit kontrollierter Uhr einen kürzlich aktiven permanenten Host nach verspätetem Reconnect und einen wirklich inaktiven Host über mehrere Neustarts prüfen. Das exakte Ablaufdatum eines temporären Hosts muss in beiden Fällen wirksam bleiben. Für zwei meldende Hosts unveränderte und wechselnde Grantmengen, Wiederauftauchen, Reihenfolge, ungültige Meldungen und eine einmalig verbuchte Ausgabe durchspielen. Eine vollständige unveränderte Meldung soll höchstens den Kontocheckpoint auslösen. Für Codex, Grok und Kimi entsteht dadurch kein neuer Poll.

## 9. Doppelte Materialisierungen und stillgelegte Tabellen bewerten

**Befund.** 156 reale Tabellen stehen 153 expliziten Drizzle-Tabellendeklarationen gegenüber. Die drei zusätzlichen Tabellen `cli_auth_requests`, `dashboard_graph_claude_quota_snapshots` und `wrapper_v2_binaries` sind als Kompatibilitätsbestand dokumentiert. Die Tabellenstatistik schätzte sie leer, ihre vorhandenen kumulativen Fetch-/Insert-/Update-/Delete-Zähler standen bei null. Der heutige Wrapper-Registry-Code liest Manifest und Datei. `dashboard_graph_quota_snapshots` ist ein anderer Fall. Für diese Tabelle existiert noch Retentionscode, die gemessenen kumulativen Handlerzähler waren 12.627 Fetches, 19 Inserts, 39 Deletes. Ein historischer Insert-Zähler weist keinen aktiven Writer in der untersuchten Fassung nach. [Tabellenvertrag](../interface-db.md#L193) · [Registry](../../api/src/services/wrapper-bin-registry.ts#L242) · [Graph-Retention](../../api/src/services/server-retention/cold.ts#L40)

| Daten | Rekonstruktionsquelle und heutige Nutzung | Entscheidung für eine spätere Änderung |
|---|---|---|
| `shared_memory_chunks` | Inhalt und deterministische Segmentierung liefern Text, Offsets und Reihenfolge. Unveränderte Dokumentstände werden schon übersprungen. Eine Änderung ersetzt die Segmentzeilen. Die Owner-Suche baut bereits einen RAM-Index, die Suche ohne Owner und Abschnittsabfragen verwenden SQL. Die höchste ältere Segmentrevision geht in die Hydration ein. | Zuerst Revisionsobergrenze und Tombstones sichern. Leser auf versionierte Segmentierung umstellen oder einen regenerierbaren SQL-Suchindex für die tatsächlich benötigten Leser behalten. [Writer](../../api/src/services/shared-memories.ts#L1161) · [RAM-Suche](../../api/src/services/runtime-knowledge.ts#L21) · [SQL-Suche](../../api/src/services/shared-memories.ts#L308) · [Hydration](../../api/src/control-plane/state/hydrate.ts#L74) |
| `auth_entries` | Beim Speichern eines neuen kanonischen Payloads werden auch ausgewählte Einzel-Tokens verschlüsselt gespeichert. Für neue Formate liegen die Angaben im kanonischen Body vor. Bei der untersuchten Serveranwendung fand sich kein fachlicher SELECT auf die Einzelprojektion. Ältere Payloads können mehrere Ziele oder keinen Body haben. | Format und Leser zuerst prüfen. Nur für nachweislich abgedeckte Generationen Spiegelwrites abschalten. Kanonische Historie, Proof, Generation, Refresh-Zuständigkeit und alte ausschließlich hier vorhandene Daten erhalten. [Writer](../../api/src/services/canonical-auth-store.ts#L247) · [Gemeinsame Aufbewahrung](../../api/src/services/auth-generation-retention.ts#L104) |
| `host_auth_digests` | Die Zeitpunkte der ersten und letzten Beobachtung eines bestimmten Digests an einem Host sind historische Tatsachen. `host_auth_states` kennt die aktuelle Zuordnung. | Aktuellen Stand und belegte Historienanforderung getrennt prüfen. Wird nur die letzte Zuordnung gebraucht, künftige zusätzliche Beobachtungen begrenzen. Historische Zeiten lassen sich aus einem heutigen Head nicht ersetzen. [Schreibpfad](../../api/src/services/canonical-auth-store.ts#L907) |
| Drei Legacy-Tabellen und alter Graph | Die drei stummen Tabellen belegen zusammen geschätzt rund 0,16 MiB. Einmalige Altdatenbereinigung bringt hier praktisch keinen Gewinn für die laufende CPU. | Erst alte Owner-/Wrapper-Versionen, externe SQL-Leser, Basisinstallation, Views, Fremdschlüssel und frühere Releases prüfen. Bei der Graph-Tabelle zuerst alle Retentionsreferenzen kompatibel auslaufen lassen. [Basisschema](../../api/src/db/baseline/schema.sql) · [Offline-Compaction](../../api/src/ops/retention-maintenance.ts#L47) |

**Einführung und Abnahme.** Eine spätere Bereinigung braucht eine nummerierte idempotente Migration mit passender Schemaabbildung. Fresh-Install, Upgrade aus realistischen Altformaten, wiederholte Migration und Neustart separat testen. Für Segmente Schattenvergleich von Unicode, Ordinal, Offsets, Revision und Trefferqualität durchführen. Für Credential-Formate ausschließlich geschützte Vergleiche ohne Tokenwerte in Diagnose oder Logs verwenden. Die Hauptmessung begründet für diese Kandidaten keine höhere Priorität als für die Einträge 1 bis 7.

## Was der Communicator übernehmen kann

Der Orchestrator besitzt schon einen exklusiven **serverseitigen Owner** mit Datenbank- und Storage-Lock. Er hält die aktuelle Metadatenansicht, schützt den Schreibpfad und hydratisiert sie nach Neustart. Der **Communicator** ist der lokale Prozess pro Host/Nutzer, der mehrere native Agenten mit diesem Owner verbindet. Mehrere gleichzeitig schreibende API-Instanzen sind im geprüften Modell nicht vorgesehen. Maßgeblich für einen geplanten Wechsel oder Ausfall ist die Übernahme durch eine neue gefencete Owner-Epoche. [Start und Exklusion](../../api/src/server.ts#L55) · [Owner-Vertrag](../control-plane-owner.md) · [Communicator-Protokoll](../communicator.md)

| Verantwortung | Ort | Verhalten bei Trennung und Wiederanlauf |
|---|---|---|
| Transport-Keepalive, lokaler Socket, vorhandene native Instanz, Gate-Beobachtung, gebündelter Content-Sync | Communicator. Aktuellen Stand und tatsächliche Wechsel an den Owner melden. Für unveränderte Verbindung ist kein SQL-Heartbeat erforderlich. | Nach Reconnect aktuellen Snapshot mit frischem Verbindungs- und Generationsnachweis anbieten. Altes `connected` verleiht keine Berechtigung. |
| Rein beobachteter Fortschritt und lokale Zustandsanzeige | Lokale Beobachtungen zusammenfassen. Der Owner hält die flottenweit sichtbare, verwerfbare Projektion im RAM. | Während einer Lücke Zustand als unbekannt behandeln. Reminder konservativ neu terminieren. Ein serverseitiger Termin bleibt wirksam, wenn der Host ausfällt. |
| Topologie, aktuell beobachtete Mitgliedschaft, Hostnamenauflösung, Quota-Empfängerauswahl, aktuelle Such-/Vorschauindizes | Owner-RAM aus kleinen dauerhaften Fakten und authentifizierten Verbindungen. Nur Abonnenten mit passender Berechtigung versorgen. | Aus kanonischen Zeilen und frischen lokalen Beobachtungen aufbauen. Grenzwerte und Startzeit unabhängig von abgelaufener Historie prüfen. |
| Globale Leases, Ressourcen-/Git-Exklusivität, Kontoauswahl, Fristen, Schlüsselrotation, Auth-Verifikation | Zentraler Owner mit dauerhaftem fachlichem Zustand und zentraler Entscheidung über konkurrierende Hosts. | Sichere Wiederaufnahme braucht alten Anspruch, Identität, Generation, Entscheidung bzw. ausstehenden Nachweis. Ein Host kennt die Konkurrenten anderer Hosts nicht. |
| Nachrichteninhalt, offene Aufträge, ACK/Annahme, Ergebnis, Outbox, ungewisser Abschluss, Benutzerentscheidungen, lesbarer Verlauf | MySQL für die zugesicherte Aufbewahrung. Der Communicator transportiert und kann mit derselben ID erneut anfragen. | Geschlossene oder neu gebundene Verbindung kann später genau denselben Auftrag wiederfinden. Ungewisse Zustellung darf keinen zweiten Versand oder eine doppelte Ausführung erzwingen. |
| Messzeitreihen, Beleg für eine Secret-Ausgabe, Ausgaben eines Banked Reset | Ereignis bzw. fachliche Änderung dauerhaft speichern. Aktuellen Wasserstand und bereits aggregierte Diagnostik nur soweit gebraucht aktualisieren. | Ein Provider liefert später womöglich einen anderen Wert. Das frühere Messergebnis oder die einmalige Ausgabe ist kein rekonstruierbarer Livezustand. |

Der November-Test mit 1, 20 und 200 simulierten Communicatoren, jeweils 0, 1 und 5 Tabs, ist hierfür ein guter Kontrollfall. Die ruhigen Zehn-Minuten-Fenster hatten null Anwendungs-SQL. Der Matrix fehlten aktive Providerkonten, reale Arbeitswechsel und ein produktiv gewachsener Datenbestand. Sie belegt den vorhandenen SQL-freien Leerlauf. Die jetzigen Befunde betreffen Arbeiten, die zwischen zwei Pings stattfinden oder bei einer tatsächlichen Änderung starten. [Historische Messung mit Versuchsaufbau und Rohzahlen](orchestrator-idle.md#normal-image-and-process-boundary)

## Reihenfolge und belastbarer Nachweis

1. **Verfügbarkeit zuerst.** Eintrag 1 auf einer isolierten Datenbank mit großen Mengen abgeschlossener und offener Ereignisse prüfen. Die bestehende Obergrenze ist wirksam. Ihre bloße Erhöhung verschiebt die Speicher- und Startkosten.
2. **Latenz und Nachfrage gemeinsam senken.** Einträge 2 und 3 sind unabhängig instrumentierbar. Der Worker-Versuch hat eine exakte Ausgangszahl und die beiden Konto-SELECTs haben eindeutige Digests. Als nächste Schnitte bieten sich die Metadatenprojektion aus Eintrag 6 und fachlich gezielte Retentionssignale aus Eintrag 4 an.
3. **Schreibverstärkung und CPU-Fan-out gezielt umbauen.** Für Eintrag 5 den auf `main` vorhandenen Quittungspfad mit einem ungewissen Commit, spätem Outbox-Effekt und externem Replay gegen MySQL abnehmen. Eintrag 7 mit Profilen und Zählern je Ereignis eingrenzen. Die historischen Watchdog-Zahlen nach einem unabhängig erfolgten Rollout neu messen. Einträge 8 und 9 nach Produktionsprofil und geforderter Historie priorisieren.
4. **Eine aktive Lastmatrix als Releasevergleich ergänzen.** Vorher/nachher dieselben deterministischen Eingabefolgen mit 5, 20, 100, 200 und 500 Agenten ausführen. Ein Host mit vielen Sitzungen und viele Hosts mit jeweils wenigen Sitzungen sind verschiedene Fälle. Quotenfenster, Accounts und Engines konstant halten bzw. jeweils nur eine Dimension variieren. Getrennte Szenarien für Ruhe, echte Activity-/Gate-Wechsel, leere Claims, echte Nachrichten mit verlorenem ACK, Kontoreset, Viewer mit offenen Notices, laufende Retention und Reconnect-Welle. Einen alten Client ohne neue Stream-Fähigkeiten mitführen.
5. **Messgrößen.** Pro Szenario API- und MySQL-CPU in Kernsekunden, p50/p95/p99 für `/auth`, MCP, Nachrichtenzustellung und Owner-Warteschlange, SQL je Befehlsart, Decrypts, bearbeitete Sitzungen/Streams, Event-Loop-Verzögerung, GC, Speicher und Kaltstartdauer aufnehmen. Einen kurzen Stack-Sampler im isolierten API-Prozess ergänzen. SQL-/Ratenverhältnisse allein liefern keine kausale Zerlegung der Node-CPU. Pflichtproben bei Crash direkt vor und nach Commit, altem ACK, neuem Owner, Rechteentzug und Host-Disconnect. Ersparnisse aus denselben Ereignissen nur einmal zählen.

Die ursprüngliche Bestandsaufnahme umfasste Analyse, Messung und Lösungsentwurf. Die später ausgeführten API-, Go-, Browser-, Produktions- und Skalierungsprüfungen stehen am Anfang dieses Berichts. Der aktive 200er-Versuch verwendete simulierte Communicatoren, echte Verbindungen und die fachlichen Nachrichtenendpunkte. Ein Produktionsversuch mit 100–500 gleichzeitig inferierenden nativen Modellprozessen und ein produktives CPU-Funktionsprofil stehen aus.

## Messverfahren zum Nachvollziehen

Für ein ruhiges Beobachtungsfenster zwei Schnappschüsse derselben kumulativen Zähler nehmen und erst außerhalb von MySQL subtrahieren. Serveridentität, Startup-/Uptime und Container-ID müssen in beiden gleich sein. Mit `performance_schema` als Standardschema ausführen, damit die Diagnose-Digests getrennt bleiben. Es wurden weder Statistiken zurückgesetzt noch der General- oder Slow-Query-Log aktiviert. Für die Handler sind die **Deltas** von `COUNT_FETCH`, `COUNT_INSERT`, `COUNT_UPDATE`, `COUNT_DELETE` relevant. Das sind keine InnoDB-Seiten-I/Os.

```sql
SELECT DIGEST, COUNT_STAR, SUM_TIMER_WAIT, SUM_ROWS_EXAMINED,
       SUM_ROWS_SENT, SUM_ROWS_AFFECTED
FROM performance_schema.events_statements_summary_by_digest
WHERE SCHEMA_NAME = 'codex_auth' AND DIGEST IS NOT NULL;

SELECT OBJECT_NAME, COUNT_FETCH, COUNT_INSERT, COUNT_UPDATE, COUNT_DELETE
FROM performance_schema.table_io_waits_summary_by_table
WHERE OBJECT_SCHEMA = 'codex_auth';

SELECT COUNT(*) AS scope_rows_bounded
FROM (
  SELECT sequence
  FROM codex_auth.agent_scope_events FORCE INDEX (uq_scope_event_seq)
  LIMIT 100001
) AS scope_window;
```

Ein getrenntes, unabhängiges Beobachtungsfenster von **15:12:24 bis 15:14:05 UTC** auf demselben Produktionscheckout und in derselben Containerinstanz bestätigte das Bild. In 101,05 s maßen wir 93,6 % eines Kerns für die API, 3,6 % für MySQL, 1.164 FQDN- und 479 Auth-Body-Abfragen bei 3.062 ausgewählten Schema-Statements. Für den gesamten Host ergab `/proc/stat` über alle acht CPUs 18,4 % beschäftigt bei 0,2 % I/O-Wartezeit. Es war also eine hohe Auslastung eines API-Kerns messbar. Dieses Fenster bildet eine frühere vollständige Hostüberlast nicht ab. Es liefert die Tabellenwerte im Anhang.

<details>
<summary>Isolierte Quota-Worker-Probe auf biest reproduzieren</summary>

Aus `api/` mit den vorhandenen Abhängigkeiten ausführen. Der Versuch verwendet den realen Auswahlcode und zählt die Aufrufe von `sessions.by`. Alle Testzeilen sind berechtigt. Er benötigt keine Datenbank oder Netzwerkverbindung.

```sh
ressourcinator run --profile small --purpose "Quota-Worker Kandidaten zählen" -- \
  env TSX_DISABLE_CACHE=1 node --import tsx --input-type=module - <<'JS'
import { startQuotaWorker } from './src/ops/quota-worker.ts';
import { bindOwnerMaintenanceCommands } from './src/ops/owner-maintenance.ts';
import { bindOwnerRuntime } from './src/control-plane/state/runtime.ts';

async function measure(n) {
  let selections = 0, handled = 0, pending, close;
  const rows = Array.from({ length: n }, (_, i) => ({
    id: String(i), providerAccountId: 1, agentBusAddressId: String(i), endedAt: null
  }));
  const db = {}, view = {}, noop = () => {}, subscribe = () => noop;
  const snapshot = {
    revision: { epoch: 'test' }, table: () => view,
    sessions: { by() { selections++; return rows; } }
  };
  bindOwnerRuntime(db, {
    assertOwner: noop, state: { snapshot: () => snapshot, subscribe },
    deadlines: {
      cancel() { pending = undefined; },
      schedule(_key, _when, fire) { pending = fire; }
    }
  });
  bindOwnerMaintenanceCommands(db, {
    facts: { revision: () => '1' }, subscribeFacts: subscribe,
    async run() { handled++; return { observed: true }; }
  });
  const app = {
    log: { warn(e) { throw e; } },
    addHook(_name, fn) { close = fn; }
  };
  startQuotaWorker(app, db, {}, {});
  for (let i = 0; pending && i < n + 3; i++) {
    const run = pending;
    pending = undefined;
    await run();
  }
  await close();
  if (handled !== n) throw new Error('Unvollständiger Durchlauf');
  console.log(n, handled, selections, n * selections);
}
for (const n of [5, 20, 100, 200, 500]) await measure(n);
JS
```

</details>

## Anhang · Alle 156 Produktionstabellen

Die Tabelle je Fachgebiet verbindet **beobachtete Aktivität** mit einem **auffindbaren Codepfad**. Die Zahlen sind ausschließlich aus dem 101-Sekunden-Fenster. Bei 154 Tabellen gab es eine Zeile in der Handlerstatistik. 30 davon hatten Fetches und 24 mindestens eine Schreiboperation. Eine Null bedeutet keine beobachtete Operation in diesem Zeitraum. Ein Strich bezeichnet einen fehlenden Instrumentierungseintrag. Eine wenig verwendete Tabelle kann trotzdem für Wiederanlauf, Rechte oder Nutzerinhalte unverzichtbar sein.

Der statische Quercheck fand in `api/src` auf `03144dffe` 1.219 Aufrufstellen mit dem syntaktischen Muster `.insert(Tabelle)`, `.update(Tabelle)` oder `.delete(Tabelle)` für einen deklarierten Tabellennamen, verteilt auf 147 Tabellen und 188 Dateien. Diese Zahl ist ein Navigationsmaß. Dynamische Tabellenhelfer, direkte SQL-Strings, Kaskaden, Migrations-DDL, ältere Pfade und externe SQL-Clients sind damit nicht vollständig gezählt. Der Anhang ergänzt solche Fälle ausdrücklich. Die Links führen zu einer repräsentativen Schreibstelle je Tabelle bzw. zur gekennzeichneten Bestandsdokumentation. Statische Treffer und Tabellenwerte bleiben auf ihren genannten Ständen. Die Verweise auf später veränderte Dateien sind bis einschließlich `1475adb22` überprüft. Bei späteren Änderungen lassen sich die ursprünglichen Quelltexte mit `git show <Commit>:<Datei>` aufrufen. Ein vorhandener Kompatibilitätspfad kann seltener laufen als ein dynamischer Writer.

### Owner, Konfiguration und Migrationen

Die Owner-Sequenz und Epochenprüfung schützen atomare Änderungen. Die Outbox hält ausstehende Außenwirkungen fest. Einstellungen, bestätigte Fortschritte und bloße Anzeigezeitpunkte im Sammelbestand `versions` benötigen jeweils einen eigenen Persistenzgrund. Siehe Einträge 4 und 5.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `control_plane_command_receipts` | 1.024 | 166 | 166 | 199 | [Reservierung:86](../../api/src/control-plane/persistence.ts#L86) |
| `control_plane_outbox` | 0 | 0 | 0 | 0 | [Outbox schreiben:152](../../api/src/control-plane/persistence.ts#L152) |
| `control_plane_owner` | 166 | 0 | 166 | 0 | [Sequenz-CAS:168](../../api/src/control-plane/persistence.ts#L168) |
| `schema_migrations` | 0 | 0 | 0 | 0 | [Migrationsledger:486](../../api/src/db/migrator.ts#L486) |
| `versions` | 99 | 96 | 94 | 0 | [Retentionsstatus:401](../../api/src/services/server-retention/owner.ts#L401) |

### Hosts, Zulassung und Geräteinstallation

Registrierung, Zulassung, Ablauf, Provisionierung und bekannte Host-Identitäten tragen Betriebs- und Sicherheitsentscheidungen. Die aktuellen Sichtdaten und die beiden Verlaufsprojektionen sind in Einträgen 8 und 9 bewertet.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `auth_seed_tokens` | 0 | 0 | 0 | 0 | [services/runner-proxy.ts:136](../../api/src/services/runner-proxy.ts#L136) |
| `engine_destroy_hosts` | 0 | 0 | 0 | 0 | [services/engine-destroy.ts:184](../../api/src/services/engine-destroy.ts#L184) |
| `host_auth_digests` | 0 | 0 | 0 | 0 | [services/canonical-auth-store.ts:920](../../api/src/services/canonical-auth-store.ts#L920) |
| `host_auth_states` | 0 | 0 | 0 | 0 | [services/canonical-auth-store.ts:1631](../../api/src/services/canonical-auth-store.ts#L1631) |
| `host_spawns` | 0 | 0 | 0 | 0 | [services/host-spawn-owned.ts:100](../../api/src/services/host-spawn-owned.ts#L100) |
| `host_users` | 0 | 0 | 0 | 0 | [services/host-sync.ts:86](../../api/src/services/host-sync.ts#L86) |
| `hosts` | 1.437 | 0 | 5 | 0 | [services/host-management.ts:319](../../api/src/services/host-management.ts#L319) |
| `insecure_auth_requests` | 0 | 0 | 0 | 0 | [services/insecure-window.ts:231](../../api/src/services/insecure-window.ts#L231) |
| `insecure_domain_allows` | 0 | 0 | 0 | 0 | [services/insecure-window-admin.ts:968](../../api/src/services/insecure-window-admin.ts#L968) |
| `install_tokens` | 0 | 0 | 0 | 0 | [services/host-management.ts:259](../../api/src/services/host-management.ts#L259) |

### Provideridentität, Credentials und Laufzeitkonten

Kanonische Heads, Konten, Nachweise, Refresh-Zuständigkeit, Schlüssel und Wechsel gehören zentral zur jeweiligen Engine. Die Abfragen für die Anzeige und die optionale Einzelprojektion sind in Einträgen 3 und 9 behandelt.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `auth_canonical_heads` | 0 | 0 | 0 | 0 | [services/canonical-auth-store.ts:1442](../../api/src/services/canonical-auth-store.ts#L1442) |
| `auth_entries` | 0 | 0 | 0 | 0 | [services/canonical-auth-store.ts:254](../../api/src/services/canonical-auth-store.ts#L254) |
| `auth_payloads` | 480 | 0 | 0 | 0 | [streams/canonical-state.ts:68](../../api/src/control-plane/streams/canonical-state.ts#L68) |
| `grok_auth_refresh_state` | 0 | 0 | 0 | 0 | [streams/canonical-state.ts:169](../../api/src/control-plane/streams/canonical-state.ts#L169) |
| `kimi_auth_refresh_state` | 0 | 0 | 0 | 0 | [streams/canonical-state.ts:283](../../api/src/control-plane/streams/canonical-state.ts#L283) |
| `openai_api_keys` | 0 | 0 | 0 | 0 | [services/openai-keys.ts:109](../../api/src/services/openai-keys.ts#L109) |
| `provider_account_sessions` | 0 | 0 | 0 | 0 | [services/provider-accounts.ts:957](../../api/src/services/provider-accounts.ts#L957) |
| `provider_accounts` | 0 | 0 | 0 | 0 | [services/provider-accounts.ts:200](../../api/src/services/provider-accounts.ts#L200) |
| `provider_api_keys` | 0 | 0 | 0 | 0 | [services/provider-api-keys.ts:361](../../api/src/services/provider-api-keys.ts#L361) |
| `wrapper_signing_keys` | 0 | 0 | 0 | 0 | [ops/rotate-signing-key.ts:113](../../api/src/ops/rotate-signing-key.ts#L113) |

### Quota und Nutzungsverlauf

Messungen des Providers und beobachtete Resets enthalten nicht später ableitbare Zeitpunkte. Die aktuelle Kontosicht, Forecasts und Empfängermengen sind im RAM ableitbar. Siehe Einträge 2, 3 und 8.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `agent_quota_stops` | 0 | 0 | 0 | 0 | [services/quota-stops.ts:180](../../api/src/services/quota-stops.ts#L180) |
| `chatgpt_usage_snapshots` | 291 | 1 | 0 | 0 | [services/chatgpt-usage.ts:906](../../api/src/services/chatgpt-usage.ts#L906) |
| `claude_usage_snapshots` | 1.255 | 0 | 0 | 0 | [services/claude-usage.ts:290](../../api/src/services/claude-usage.ts#L290) |
| `grok_usage_snapshots` | 0 | 0 | 0 | 0 | [services/grok-usage.ts:339](../../api/src/services/grok-usage.ts#L339) |
| `kimi_usage_snapshots` | 0 | 0 | 0 | 0 | [services/kimi-usage.ts:302](../../api/src/services/kimi-usage.ts#L302) |
| `provider_banked_resets` | 0 | 0 | 0 | 0 | [banked-resets/store.ts:234](../../api/src/services/banked-resets/store.ts#L234) |
| `quota_emulation_states` | 0 | 0 | 0 | 0 | [services/quota-emulation.ts:168](../../api/src/services/quota-emulation.ts#L168) |

### Administration, Sicherheit und Audit

Administratorrechte, aktivierte Anmeldefaktoren, Widerrufe, Secret-Provenienz und Auditereignisse müssen wiederherstellbar sein. Ein protokollierter Secret-Abruf ist ein eigenständiges, beweispflichtiges Ereignis.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `admin_events` | 6 | 1 | 0 | 2 | [state/admin.ts:119](../../api/src/control-plane/state/admin.ts#L119) |
| `admin_passkeys` | 0 | 0 | 0 | 0 | [services/admin-passkey.ts:308](../../api/src/services/admin-passkey.ts#L308) |
| `admin_password_resets` | 0 | 0 | 0 | 0 | [services/admin-password.ts:143](../../api/src/services/admin-password.ts#L143) |
| `admin_sessions` | 0 | 0 | 0 | 0 | [services/admin-auth.ts:352](../../api/src/services/admin-auth.ts#L352) |
| `admin_users` | 0 | 0 | 0 | 0 | [services/admin-users.ts:137](../../api/src/services/admin-users.ts#L137) |
| `admin_webauthn_challenges` | 0 | 0 | 0 | 0 | [services/admin-passkey.ts:630](../../api/src/services/admin-passkey.ts#L630) |
| `connector_records` | 0 | 0 | 0 | 0 | [connectors/store.ts:56](../../api/src/services/connectors/store.ts#L56) |
| `external_clients` | 7 | 0 | 1 | 0 | [external-clients/index.ts:98](../../api/src/services/external-clients/index.ts#L98) |
| `logs` | 0 | 0 | 0 | 0 | [services/audit-log.ts:24](../../api/src/services/audit-log.ts#L24) |
| `mcp_session_tokens` | 0 | 0 | 0 | 0 | [services/mcp-session.ts:47](../../api/src/services/mcp-session.ts#L47) |
| `secrets` | 0 | 0 | 0 | 0 | [services/secrets.ts:509](../../api/src/services/secrets.ts#L509) |

### Regelwerke, Skills und Wissenssuche

Dokumente, Regeln, Revisionen und nutzergepflegte Skills sind Primärdaten. Suchsegmente und aktuelle Lesemodelle lassen sich aus ihnen gewinnen. Eintrag 9 beschreibt die Kompatibilitätsgrenzen.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `agent_policy_profile_assignments` | 0 | 0 | 0 | 0 | [services/agent-policy-profiles.ts:250](../../api/src/services/agent-policy-profiles.ts#L250) |
| `agent_policy_profiles` | 0 | 0 | 0 | 0 | [services/agent-policy-profiles.ts:140](../../api/src/services/agent-policy-profiles.ts#L140) |
| `agents_document_state` | 0 | 0 | 0 | 0 | [state/agent-documents.ts:38](../../api/src/control-plane/state/agent-documents.ts#L38) |
| `agents_documents` | 0 | 0 | 0 | 0 | [services/agents.ts:411](../../api/src/services/agents.ts#L411) |
| `claude_artifacts` | 0 | 0 | 0 | 0 | [services/claude-artifacts.ts:304](../../api/src/services/claude-artifacts.ts#L304) |
| `client_config_documents` | 0 | 0 | 0 | 0 | [services/client-config.ts:1890](../../api/src/services/client-config.ts#L1890) |
| `mcp_memories` | 0 | 0 | 0 | 0 | [services/admin-memory-lifecycle.ts:239](../../api/src/services/admin-memory-lifecycle.ts#L239) |
| `shared_memories` | 0 | 0 | 0 | 0 | [services/shared-memories.ts:1150](../../api/src/services/shared-memories.ts#L1150) |
| `shared_memory_chunks` | 0 | 0 | 0 | 0 | [services/shared-memories.ts:1164](../../api/src/services/shared-memories.ts#L1164) |
| `shared_memory_revisions` | 0 | 0 | 0 | 0 | [services/shared-memories.ts:913](../../api/src/services/shared-memories.ts#L913) |
| `skill_files` | 0 | 0 | 0 | 0 | [services/mattpocock-skills.ts:730](../../api/src/services/mattpocock-skills.ts#L730) |
| `skills` | 0 | 0 | 0 | 0 | [services/mattpocock-skills.ts:711](../../api/src/services/mattpocock-skills.ts#L711) |

### Agentenidentität, Portal und Arbeit

Sitzungsidentität, Bindungsgeneration, Freigaben, Fragen, Antworten, Arbeitsabhängigkeiten und Resultate bilden die Basis für Wiederanlauf. Eine flüchtige Aktivitätsanzeige hat andere Anforderungen als eine bestätigte Annahme oder eine offene Frage. Siehe Einträge 2 und 6.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `agent_chat_attachments` | 0 | 0 | 0 | 0 | [agent-chat/attachments-owned.ts:131](../../api/src/services/agent-chat/attachments-owned.ts#L131) |
| `agent_chat_notices` | 1.504 | 0 | 0 | 0 | [agent-supervisor/notices.ts:55](../../api/src/services/agent-supervisor/notices.ts#L55) |
| `agent_events` | 7.715 | 1 | 0 | 0 | [state/portal-events.ts:29](../../api/src/control-plane/state/portal-events.ts#L29) |
| `agent_fresh_start_grants` | 0 | 0 | 0 | 0 | [agent-messaging/task-execution.ts:169](../../api/src/services/agent-messaging/task-execution.ts#L169) |
| `agent_messages` | 0 | 0 | 0 | 0 | [agent-portal/owned.ts:986](../../api/src/services/agent-portal/owned.ts#L986) |
| `agent_name_leases` | 0 | 0 | 0 | 0 | [state/names.ts:149](../../api/src/control-plane/state/names.ts#L149) |
| `agent_name_pool` | 0 | 0 | 0 | 0 | [agent-messaging/names.ts:167](../../api/src/services/agent-messaging/names.ts#L167) |
| `agent_native_controls` | 0 | 0 | 0 | 0 | [services/native-stop.ts:94](../../api/src/services/native-stop.ts#L94) |
| `agent_prompts` | 0 | 0 | 0 | 0 | [agent-portal/owned.ts:746](../../api/src/services/agent-portal/owned.ts#L746) |
| `agent_reboot_handoffs` | 0 | 0 | 0 | 0 | [reboot-handoffs/owner.ts:169](../../api/src/services/reboot-handoffs/owner.ts#L169) |
| `agent_sessions` | 10 | 0 | 10 | 0 | [agent-portal/owned.ts:469](../../api/src/services/agent-portal/owned.ts#L469) |
| `agent_task_results` | 5 | 0 | 0 | 0 | [agent-messaging/owned-delivery.ts:279](../../api/src/services/agent-messaging/owned-delivery.ts#L279) |
| `agent_work_dependencies` | 0 | 1 | 0 | 0 | [agent-supervisor/dependencies.ts:57](../../api/src/services/agent-supervisor/dependencies.ts#L57) |
| `agent_work_states` | 20 | 0 | 20 | 0 | [agent-supervisor/arm.ts:94](../../api/src/services/agent-supervisor/arm.ts#L94) |
| `session_housekeeping_reservations` | 0 | 0 | 0 | 0 | [services/session-housekeeping.ts:94](../../api/src/services/session-housekeeping.ts#L94) |

### Nachrichtenbus, Gruppen und Konferenzen

Adressierbarkeit über einen Disconnect, Subskriptionen und zugestellte bzw. noch ungewisse Nachrichten haben Flottenwirkung. Die momentane Erreichbarkeit kann der Owner anhand aktueller Verbindungsnachweise bestimmen. Siehe Eintrag 7.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `agent_bus_addresses` | 4 | 0 | 4 | 0 | [state/messages.ts:138](../../api/src/control-plane/state/messages.ts#L138) |
| `agent_bus_conference_members` | 0 | 0 | 0 | 0 | [agent-messaging/owned-conference.ts:133](../../api/src/services/agent-messaging/owned-conference.ts#L133) |
| `agent_bus_conferences` | 0 | 0 | 0 | 0 | [agent-messaging/owned-conference.ts:441](../../api/src/services/agent-messaging/owned-conference.ts#L441) |
| `agent_bus_conversations` | 2 | 0 | 2 | 0 | [agent-messaging/owned-conference.ts:211](../../api/src/services/agent-messaging/owned-conference.ts#L211) |
| `agent_bus_groups` | 0 | 0 | 0 | 0 | [agent-room-chat/owned.ts:609](../../api/src/services/agent-room-chat/owned.ts#L609) |
| `agent_bus_messages` | 11 | 2 | 3 | 0 | [state/messages.ts:69](../../api/src/control-plane/state/messages.ts#L69) |
| `agent_bus_publications` | 0 | 0 | 0 | 0 | [agent-messaging/groups.ts:665](../../api/src/services/agent-messaging/groups.ts#L665) |
| `agent_bus_relays` | 0 | 0 | 0 | 0 | [services/agent-messaging.ts:1012](../../api/src/services/agent-messaging.ts#L1012) |
| `agent_bus_subscriptions` | 0 | 0 | 0 | 0 | [agent-room-chat/owned.ts:463](../../api/src/services/agent-room-chat/owned.ts#L463) |

### Scopes, Claims, Git und Raumchat

Ressourcen- und Git-Ansprüche entscheiden über konkurrierende Arbeit. Raumverlauf, Cursor, Operationen und Nutzeraktionen sind Teil der sichtbaren Historie. Aktuelle Mitgliedschaft und Chat-Metadaten lassen sich getrennt abbilden. Siehe Einträge 1, 6 und 7.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `agent_resource_claims` | 1 | 1 | 1 | 0 | [agent-coordination/claims.ts:215](../../api/src/services/agent-coordination/claims.ts#L215) |
| `agent_room_agent_reads` | 0 | 0 | 0 | 0 | [agent-room-chat/owned.ts:414](../../api/src/services/agent-room-chat/owned.ts#L414) |
| `agent_room_changes` | 0 | 0 | 0 | 0 | [state/room-heads.ts:44](../../api/src/control-plane/state/room-heads.ts#L44) |
| `agent_room_deliveries` | 0 | 0 | 0 | 0 | [agent-messaging/owned-conference.ts:847](../../api/src/services/agent-messaging/owned-conference.ts#L847) |
| `agent_room_events` | 0 | 0 | 0 | 0 | [state/room-heads.ts:53](../../api/src/control-plane/state/room-heads.ts#L53) |
| `agent_room_operations` | 0 | 0 | 0 | 0 | [agent-room-chat/owned.ts:523](../../api/src/services/agent-room-chat/owned.ts#L523) |
| `agent_room_pins` | 0 | 0 | 0 | 0 | [agent-room-chat/owned.ts:574](../../api/src/services/agent-room-chat/owned.ts#L574) |
| `agent_room_reactions` | 0 | 0 | 0 | 0 | [agent-room-chat/owned.ts:539](../../api/src/services/agent-room-chat/owned.ts#L539) |
| `agent_room_reads` | 0 | 0 | 0 | 0 | [agent-room-chat/owned.ts:389](../../api/src/services/agent-room-chat/owned.ts#L389) |
| `agent_scope_bindings` | 0 | 0 | 0 | 0 | [agent-coordination/index.ts:481](../../api/src/services/agent-coordination/index.ts#L481) |
| `agent_scope_events` | 0 | 6 | 0 | 0 | [state/coordination.ts:144](../../api/src/control-plane/state/coordination.ts#L144) |
| `agent_scope_members` | 2 | 0 | 2 | 0 | [state/coordination.ts:284](../../api/src/control-plane/state/coordination.ts#L284) |
| `agent_scopes` | 6 | 0 | 6 | 0 | [state/coordination.ts:212](../../api/src/control-plane/state/coordination.ts#L212) |
| `git_clones` | 0 | 0 | 0 | 0 | [generischer Git-Writer:618](../../api/src/services/git-director.ts#L618) |
| `git_merge_requests` | 0 | 0 | 0 | 0 | [generischer Git-Writer:618](../../api/src/services/git-director.ts#L618) |
| `git_worktrees` | 0 | 0 | 0 | 0 | [services/git-director.ts:1925](../../api/src/services/git-director.ts#L1925) |

### Automatisierung, Dienste und Transfers

Termine, akzeptierte Läufe, Dateien/Übergaben und Daemon-Operationen müssen die Lebenszeit eines einzelnen Hosts oder API-Prozesses überdauern. Nur diagnostischer Fortschritt kann im RAM bleiben. Siehe Eintrag 2.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `advisor_sessions` | 0 | 0 | 0 | 0 | [services/advisor.ts:387](../../api/src/services/advisor.ts#L387) |
| `agent_schedule_runs` | 0 | 0 | 0 | 0 | [schedules/owner.ts:416](../../api/src/services/schedules/owner.ts#L416) |
| `agent_schedules` | 0 | 1 | 0 | 0 | [schedules/owner.ts:643](../../api/src/services/schedules/owner.ts#L643) |
| `agent_transfer_events` | 0 | 0 | 0 | 0 | [agent-transfers/owner.ts:84](../../api/src/services/agent-transfers/owner.ts#L84) |
| `agent_transfers` | 0 | 0 | 0 | 0 | [agent-transfers/owner.ts:64](../../api/src/services/agent-transfers/owner.ts#L64) |
| `agent_watchdogs` | 26 | 1 | 26 | 0 | [agent-supervisor/arm.ts:158](../../api/src/services/agent-supervisor/arm.ts#L158) |
| `host_daemon_operations` | 0 | 0 | 0 | 0 | [streams/daemon-operations.ts:214](../../api/src/control-plane/streams/daemon-operations.ts#L214) |
| `host_daemon_portal_bindings` | 0 | 0 | 0 | 0 | [state/reboot.ts:129](../../api/src/control-plane/state/reboot.ts#L129) |
| `host_daemon_sessions` | 0 | 0 | 0 | 0 | [streams/daemon-operations.ts:213](../../api/src/control-plane/streams/daemon-operations.ts#L213) |
| `host_daemons` | 0 | 0 | 0 | 0 | [host-daemon/service.ts:304](../../api/src/services/host-daemon/service.ts#L304) |

### Rollen, Projekte und Feedback

Autorendaten, Dateien, Rollen, Vorschläge und revisionsgebundene Entscheidungen werden von den jeweiligen Fachoperationen geschrieben und später gelesen. Ihr Wert hängt nicht von der Häufigkeit ihrer Nutzung im kurzen Fenster ab.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `agent_role_assignments` | 0 | 0 | 0 | 0 | [roles/assignments.ts:591](../../api/src/services/roles/assignments.ts#L591) |
| `agent_role_blobs` | – | – | – | – | [roles/content.ts:77](../../api/src/services/roles/content.ts#L77) |
| `agent_role_proposal_events` | – | – | – | – | [roles/proposals.ts:187](../../api/src/services/roles/proposals.ts#L187) |
| `agent_role_proposals` | 0 | 0 | 0 | 0 | [roles/proposals.ts:465](../../api/src/services/roles/proposals.ts#L465) |
| `agent_role_version_files` | 0 | 0 | 0 | 0 | [roles/content.ts:224](../../api/src/services/roles/content.ts#L224) |
| `agent_role_versions` | 0 | 0 | 0 | 0 | [roles/versions.ts:119](../../api/src/services/roles/versions.ts#L119) |
| `agent_roles` | 0 | 0 | 0 | 0 | [services/roles.ts:526](../../api/src/services/roles.ts#L526) |
| `coord_project_board_columns` | 0 | 0 | 0 | 0 | [services/projects.ts:324](../../api/src/services/projects.ts#L324) |
| `coord_project_boards` | 0 | 0 | 0 | 0 | [services/projects.ts:324](../../api/src/services/projects.ts#L324) |
| `coord_project_card_deps` | 0 | 0 | 0 | 0 | [services/project-board.ts:628](../../api/src/services/project-board.ts#L628) |
| `coord_project_cards` | 1 | 0 | 1 | 0 | [services/project-board.ts:1260](../../api/src/services/project-board.ts#L1260) |
| `coord_project_changelog` | 0 | 0 | 0 | 0 | [services/project-changelog.ts:545](../../api/src/services/project-changelog.ts#L545) |
| `coord_project_events` | 711 | 1 | 0 | 0 | [state/projects.ts:24](../../api/src/control-plane/state/projects.ts#L24) |
| `coord_project_feedback` | 1 | 0 | 0 | 0 | [services/host-projects.ts:1162](../../api/src/services/host-projects.ts#L1162) |
| `coord_project_files` | 24 | 0 | 0 | 0 | [services/host-projects.ts:1075](../../api/src/services/host-projects.ts#L1075) |
| `coord_project_memories` | 3 | 0 | 0 | 0 | [services/admin-memory-lifecycle.ts:298](../../api/src/services/admin-memory-lifecycle.ts#L298) |
| `coord_project_notes` | 1 | 0 | 0 | 0 | [services/host-projects.ts:817](../../api/src/services/host-projects.ts#L817) |
| `coord_project_todos` | 0 | 0 | 0 | 0 | [services/projects.ts:324](../../api/src/services/projects.ts#L324) |
| `coord_projects` | 1 | 0 | 1 | 0 | [services/host-projects.ts:417](../../api/src/services/host-projects.ts#L417) |
| `feedback_events` | 0 | 0 | 0 | 0 | [feedback/store.ts:34](../../api/src/services/feedback/store.ts#L34) |
| `feedback_items` | 0 | 0 | 0 | 0 | [services/feedback.ts:173](../../api/src/services/feedback.ts#L173) |
| `feedback_pipeline` | 0 | 0 | 0 | 0 | [feedback/store.ts:71](../../api/src/services/feedback/store.ts#L71) |

### Workflows und Prüfaufträge

Definitionen, Versionen, Versuche, Einladungen und Bewertungen sind Benutzer- oder Wiederanlaufzustand. Ein einzelner API-Worker kann seine aktuelle fällige Auswahl daraus rekonstruieren.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `slop_job_files` | 0 | 0 | 0 | 0 | [services/slop-jobs.ts:427](../../api/src/services/slop-jobs.ts#L427) |
| `slop_jobs` | 0 | 0 | 0 | 0 | [services/slop-jobs.ts:334](../../api/src/services/slop-jobs.ts#L334) |
| `slop_runs` | 0 | 0 | 0 | 0 | [services/slop-jobs.ts:541](../../api/src/services/slop-jobs.ts#L541) |
| `workflow_mutations` | 0 | 0 | 0 | 0 | [services/workflows.ts:149](../../api/src/services/workflows.ts#L149) |
| `workflow_run_evaluations` | 0 | 0 | 0 | 0 | [workflows/owner.ts:160](../../api/src/services/workflows/owner.ts#L160) |
| `workflow_run_events` | 0 | 0 | 0 | 0 | [workflows/store.ts:136](../../api/src/services/workflows/store.ts#L136) |
| `workflow_run_invitations` | 0 | 0 | 0 | 0 | [workflows/owner.ts:147](../../api/src/services/workflows/owner.ts#L147) |
| `workflow_run_members` | 0 | 0 | 0 | 0 | [workflows/owner.ts:143](../../api/src/services/workflows/owner.ts#L143) |
| `workflow_run_tasks` | 0 | 0 | 0 | 0 | [workflows/owner.ts:151](../../api/src/services/workflows/owner.ts#L151) |
| `workflow_runs` | 0 | 0 | 0 | 0 | [workflows/owner.ts:140](../../api/src/services/workflows/owner.ts#L140) |
| `workflow_task_attempts` | 0 | 0 | 0 | 0 | [workflows/owner.ts:155](../../api/src/services/workflows/owner.ts#L155) |
| `workflow_versions` | 0 | 0 | 0 | 0 | [workflows/owner.ts:137](../../api/src/services/workflows/owner.ts#L137) |
| `workflows` | 0 | 0 | 0 | 0 | [workflows/owner.ts:134](../../api/src/services/workflows/owner.ts#L134) |

### Companion, Benachrichtigungen und Chatty

Pairings, Follows, Lesecursor, Zustellversuche und bestätigte Aktionen haben nutzerbezogene Bedeutung. Die aus Sitzungen berechnete Karten- und Raumansicht ist Gegenstand von Eintrag 6.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `chatty_actions` | 0 | 0 | 0 | 0 | [chatty/coordinator.ts:656](../../api/src/services/chatty/coordinator.ts#L656) |
| `chatty_conversations` | 0 | 0 | 0 | 0 | [chatty/owner-store.ts:418](../../api/src/services/chatty/owner-store.ts#L418) |
| `chatty_events` | 0 | 0 | 0 | 0 | [chatty/owner-store.ts:96](../../api/src/services/chatty/owner-store.ts#L96) |
| `chatty_runs` | 0 | 0 | 0 | 0 | [chatty/owner-store.ts:205](../../api/src/services/chatty/owner-store.ts#L205) |
| `chatty_sessions` | 0 | 0 | 0 | 0 | [chatty/owner-store.ts:80](../../api/src/services/chatty/owner-store.ts#L80) |
| `companion_daemon_follows` | 0 | 0 | 0 | 0 | [companion/remote.ts:469](../../api/src/services/companion/remote.ts#L469) |
| `companion_devices` | 2 | 0 | 2 | 0 | [companion/devices.ts:95](../../api/src/services/companion/devices.ts#L95) |
| `companion_follows` | 0 | 0 | 0 | 0 | [companion/devices.ts:228](../../api/src/services/companion/devices.ts#L228) |
| `companion_notifications` | 0 | 0 | 0 | 0 | [companion/push-owner.ts:345](../../api/src/services/companion/push-owner.ts#L345) |
| `companion_pairings` | 0 | 0 | 0 | 0 | [companion/devices.ts:63](../../api/src/services/companion/devices.ts#L63) |
| `companion_reads` | 0 | 0 | 0 | 0 | [companion/reads.ts:46](../../api/src/services/companion/reads.ts#L46) |
| `companion_room_prefs` | 0 | 0 | 0 | 0 | [companion/devices.ts:260](../../api/src/services/companion/devices.ts#L260) |

### Altbestand und graphbezogene Retention

Für diese Tabellen bezeichnet der letzte Verweis je nach Fall die heutige Retention oder den dokumentierten Altbestand. Siehe Eintrag 9.

| Tabelle | Fetch | Insert | Update | Delete | Codebeleg |
|---|---:|---:|---:|---:|---|
| `cli_auth_requests` | 0 | 0 | 0 | 0 | [Legacy-Vertrag:193](../../docs/interface-db.md#L193) |
| `dashboard_graph_claude_quota_snapshots` | 0 | 0 | 0 | 0 | [Legacy-Vertrag:198](../../docs/interface-db.md#L198) |
| `dashboard_graph_quota_snapshots` | 3 | 0 | 0 | 0 | [Retention:50](../../api/src/services/server-retention/cold.ts#L50) |
| `wrapper_v2_binaries` | 0 | 0 | 0 | 0 | [Legacy-Vertrag:202](../../docs/interface-db.md#L202) |
