# wirspielenboerse

Börsenspiel für eine Runde von 10 bis 30 Leuten. Jeder bekommt 100.000 € Spielgeld und handelt ein Jahr lang Aktien, Indizes, Staatsanleihen, Rohstoffe, Krypto und Währungen, long oder short, mit oder ohne Hebel. Eine Bestenliste läuft live mit.

GitHub Pages liefert nur die Seite aus. Portfolios, Orders und Kurse liegen in einer kostenlosen Datenbank bei Supabase. Dort läuft jede Minute auch der Kursabruf: Aktien, Fonds und Rohstoffe von [Sparcero](https://sparcero.com), Krypto und Währungen von Kraken. Beides ist kostenlos.

## Einrichten (etwa 15 Minuten)

**1. Datenbank anlegen**

1. Auf [supabase.com](https://supabase.com) registrieren und ein neues Projekt anlegen, Region Frankfurt. Die „Data API“ muss eingeschaltet bleiben.
2. Links den **SQL Editor** öffnen, den kompletten Inhalt von `supabase/setup.sql` einfügen und auf **Run** klicken. Supabase warnt vor löschenden Befehlen, das ist hier in Ordnung. Ob mit oder ohne RLS ist egal.
3. Unten erscheint „14 Kurse geladen“. Das sind Krypto und Währungen, der Rest braucht einen Schlüssel.
4. Bei [sparcero.com](https://sparcero.com) kostenlos registrieren (nur E-Mail) und den API-Schlüssel kopieren.
5. Im SQL Editor ausführen, mit deinem Schlüssel:

   ```sql
   update game.settings set api_key = 'HIER_DEIN_SCHLUESSEL';
   select game.tick();
   ```

   Jetzt sollten rund 140 Kurse geladen sein. Der Schlüssel gehört nur hierhin, nicht in `config.js` und nicht auf GitHub.

**2. Seite verbinden**

1. In Supabase oben auf **Connect** klicken (oder unter Settings › API Keys nachsehen) und die Projekt-URL und den **Publishable key** kopieren.
2. Beides in `config.js` eintragen. Diese zwei Werte dürfen öffentlich sein. Den Secret Key niemals eintragen.

**3. Auf GitHub Pages veröffentlichen**

1. Auf GitHub ein neues öffentliches Repository anlegen.
2. **Add file › Upload files** wählen und den Inhalt dieses Ordners hineinziehen. `index.html` muss auf der obersten Ebene liegen.
3. Unter **Settings › Pages** bei „Source“ **Deploy from a branch** wählen, dann `main` und `/ (root)`, und speichern.
4. Nach ein bis zwei Minuten läuft die Seite unter `https://DEINNAME.github.io/REPOSITORY/`.

Tipp: Der Link ist öffentlich. Mit einem Einladungscode bleiben Fremde draußen, siehe `supabase/verwaltung.sql`.

## Verwaltung

Unter `#/verwaltung` (Link ganz unten auf der Seite) siehst du alle Spieler, Portfolios, Vorgänge und Fehlermeldungen und änderst Einladungscode, Zinsen, Gebühren und Werte. Das Passwort legst du einmal im SQL Editor fest, nicht im Code:

```sql
select game.admin_passwort('mindestens 10 Zeichen');
```

## Anpassen

| Was | Wo |
|---|---|
| Titel der Seite | `config.js` |
| Startgeld, Zinsen, Gebühren, Spielzeitraum, Einladungscode | Tabelle `game.settings`, Beispiele in `supabase/verwaltung.sql` |
| Wertpapiere und maximaler Hebel | Liste in `supabase/setup.sql`, danach die Datei erneut ausführen |
| Farben und Schrift | oben in `assets/style.css` |

`setup.sql` lässt sich jederzeit erneut ausführen. Spielstände und Einstellungen bleiben erhalten.

## Gut zu wissen

- **Kursquelle:** Sparcero sammelt die Handelsdaten, die EU-Börsen nach 15 Minuten kostenlos veröffentlichen müssen. Zeigen darfst du sie, solange niemand dafür bezahlt und „Data by Sparcero“ auf der Seite steht (steht unten). Der Dienst ist noch sehr jung. Fällt er aus, warten Orders, und Spielstände bleiben erhalten.
- **Verzögerung:** Krypto und Währungen sind in Echtzeit. Bei allem anderen gilt der erste Börsenkurs nach dem Abschicken der Order, der etwa 15 Minuten später eintrifft. So kann niemand mit Wissen handeln, das im Spiel noch nicht angekommen ist.
- **Ausschüttungen:** Staatsanleihen zahlen monatlich, viele Aktien vierteljährlich. Die Sätze sind grob von Hand gesetzt und stehen in `supabase/setup.sql` unter „Künstliche Ausschüttungen“. Der Ertrag läuft täglich auf, damit niemand kurz vor dem Stichtag einsteigt und abkassiert.
- **Echte Dividendentage:** Am Tag einer echten Dividende fällt der Börsenkurs. Wer kurz vorher shortet, könnte das ausnutzen. Mit `game.dividende` belastest du solche frischen Shorts (siehe `supabase/verwaltung.sql`).
- **Aktiensplits:** Ab 3:1 werden sie automatisch erkannt. Halbiert sich ein Kurs schlagartig, hält das Spiel ihn bis zu 24 Stunden an, und du entscheidest mit `game.split` oder `game.kurs_ok`.
- **Anmeldung:** Ohne PIN kann jeder mit dem Link ein Portfolio öffnen. Wer das nicht will, vergibt beim Mitmachen eine PIN.
- **Pausieren:** Supabase legt kostenlose Projekte still, wenn eine Woche lang kaum etwas passiert, und warnt vorher per E-Mail. Solange mitgespielt wird, sollte das nicht vorkommen. Falls doch: im Dashboard auf „Resume“ klicken.

## Wenn etwas hakt

- **Seite zeigt „Die Datenbank antwortet nicht“:** Adresse und Schlüssel in `config.js` prüfen und ob `setup.sql` ohne Fehler durchlief.
- **Nur 14 Kurse geladen:** Der Sparcero-Schlüssel fehlt oder ist falsch. `select * from game.log order by id desc limit 20;` zeigt den Grund.
- **Ein Wert fehlt in der Liste:** Es gibt dafür gerade keinen Kurs, oder er passte nicht zur ISIN.  Die Abfrage dazu steht in `supabase/verwaltung.sql`.
