-- Nützliche Befehle für den Spielleiter. Einzeln in den SQL-Editor kopieren, nicht alles auf einmal ausführen.

-- Admin-Passwort setzen oder zurücksetzen (mindestens 10 Zeichen)
select game.admin_passwort('HIER_DEIN_PASSWORT');

-- Läuft alles? letzter Abruf, Anzahl Kurse, Werte ohne Kurs, letzte Fehler
select now() - last_tick as letzter_abruf_vor, (select count(*) from game.quotes) as kurse from game.settings;
select id, feed, name from game.instruments where active and id not in (select id from game.quotes);
select * from game.log order by id desc limit 20;

-- Sparcero-Schlüssel eintragen und sofort Kurse laden
update game.settings set api_key = 'HIER_DEIN_SCHLUESSEL';
select game.tick();

-- Echter Dividendentag: belastet Shorts der letzten 14 Tage (Kürzel, Euro je Stück)
select game.dividende('ALV', 17.10);

-- Aktiensplit von Hand (hier 2:1), wenn ein Kurs angehalten wurde. War es ein echter Absturz: select game.kurs_ok('KO');
select game.split('KO', 2);

-- Einladungscode setzen, damit keine Fremden mitspielen (leer = aus)
update game.settings set invite_code = 'keynes';

-- PIN eines Spielers löschen (danach kommt er ohne PIN hinein)
update game.players set pin_hash = null, fails = 0, locked_until = null where name = 'Name';

-- Spieler samt Portfolio löschen
with weg as (delete from game.players where name = 'Name' returning id)
delete from game.snapshots where player_id in (select id from weg);

-- Zinsen anpassen, etwa nach einem EZB-Entscheid (gilt rückwirkend für laufende Hebelpositionen)
update game.settings set cash_rate = 0.03, fin_rate = 0.045;

-- Ausschüttung ändern, hier Allianz auf 4 % im Jahr (setup.sql setzt sie beim erneuten Ausführen zurück)
update game.instruments set yield = 0.04 where id = 'ALV';

-- Maximalen Hebel ändern (setup.sql setzt ihn beim erneuten Ausführen zurück)
update game.instruments set max_lev = 5 where cat = 'aktie';

-- ALLES löschen und von vorn beginnen: Spieler, Portfolios, Verlauf
truncate game.players, game.sessions, game.positions, game.orders, game.plans, game.trades, game.snapshots restart identity;
update game.settings set ended = false, bench_entry = null;
