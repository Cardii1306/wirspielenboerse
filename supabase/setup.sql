-- ============================================================================
--  wirspielenboerse – komplettes Backend für Supabase
--  Einmal vollständig in den SQL-Editor kopieren und ausführen.
--  Erneutes Ausführen ist unbedenklich: Spielstände und Einstellungen bleiben.
-- ============================================================================

create extension if not exists http with schema extensions;
create extension if not exists pg_cron;

-- Alles Interne liegt im Schema "game". Es ist über die API nicht erreichbar;
-- der Browser darf nur die bs_*-Funktionen ganz unten aufrufen.
create schema if not exists game;
revoke all on schema game from public;

-- ---------------------------------------------------------------- Einstellungen
create table if not exists game.settings (
  only_row     boolean primary key default true check (only_row),
  start_at     timestamptz not null default '2027-01-01 00:00 Europe/Berlin',
  end_at       timestamptz not null default '2028-01-01 00:00 Europe/Berlin',
  start_cash   double precision not null default 100000,
  cash_rate    double precision not null default 0.0275,  -- Zins aufs Guthaben p. a. (EZB-Einlagesatz seit 23.12.2026)
  fin_rate     double precision not null default 0.0425,  -- Zins auf geliehenes Geld bei Long mit Hebel p. a.
  short_fee    double precision not null default 0.01,    -- Leihgebühr auf das Short-Volumen p. a.
  order_fee    double precision not null default 1,       -- Euro pro Order
  spread       double precision not null default 0.0005,  -- halbe Geld-Brief-Spanne (0,05 %)
  min_stake    double precision not null default 100,
  max_players  int not null default 30,
  invite_code  text not null default '',                  -- leer = jeder mit dem Link kann mitmachen
  max_quote_age interval not null default '3 minutes',    -- ältere Kurse: Order wartet auf den ersten Kurs nach der Order
  benchmark    text not null default 'EUNL',
  bench_entry  double precision,
  ended        boolean not null default false,
  last_tick    timestamptz,
  time_offset  interval not null default '0'              -- nur zum Testen
);
alter table game.settings add column if not exists api_key text not null default '';  -- Sparcero-Schlüssel
alter table game.settings add column if not exists eu_url text not null default 'https://mifid.sparcero.com/api/1.0/cgi';
alter table game.settings add column if not exists kraken_url text not null default 'https://api.kraken.com/0/public';
insert into game.settings default values on conflict do nothing;
update game.settings set max_quote_age = '3 minutes' where max_quote_age = '20 minutes';

-- ---------------------------------------------------------------- Tabellen
create table if not exists game.instruments (
  id text primary key, feed text not null unique, invert boolean not null default false,
  name text not null, cat text not null, sub text not null default '',
  max_lev int not null, sort int not null, active boolean not null default true
);
alter table game.instruments add column if not exists src text not null default 'eu';   -- 'eu' = Sparcero (feed ist die ISIN), 'kraken'
alter table game.instruments add column if not exists ref double precision;              -- Kurs vom 23.12.2026 in Euro, prüft beim ersten Abruf die ISIN
alter table game.instruments add column if not exists yield double precision not null default 0;  -- künstliche Ausschüttung pro Jahr, 0.03 = 3 %
alter table game.instruments add column if not exists pay_months int not null default 3;          -- 1 = monatlich, 3 = vierteljährlich
create table if not exists game.quotes (
  id text primary key references game.instruments(id) on delete cascade,
  price double precision not null, prev double precision, currency text not null,
  eur double precision, market_time timestamptz not null,
  reg_start timestamptz, reg_end timestamptz, updated_at timestamptz not null,
  hold_since timestamptz
);
create table if not exists game.players (
  id serial primary key, name text not null, name_key text not null unique,
  pin_hash text, cash double precision not null, cash_ts timestamptz not null,
  interest double precision not null default 0,
  fails int not null default 0, locked_until timestamptz, created_at timestamptz not null
);
alter table game.players add column if not exists pin_salt text;   -- bleibt beim Umbenennen gleich, damit die PIN weiter passt
create table if not exists game.admin (
  only_row boolean primary key default true check (only_row), salt text, pw_hash text,
  fails int not null default 0, locked_until timestamptz
);
insert into game.admin default values on conflict do nothing;
create table if not exists game.admin_sessions (token_hash text primary key, expires_at timestamptz not null);
create table if not exists game.sessions (
  token_hash text primary key, player_id int not null references game.players(id) on delete cascade,
  created_at timestamptz not null default now()
);
create table if not exists game.plans (        -- Sparpläne
  id bigserial primary key, player_id int not null references game.players(id) on delete cascade,
  instrument text not null references game.instruments(id), amount double precision not null,
  every text not null check (every in ('woche','zweimal','monat')), next_at timestamptz not null, created_at timestamptz not null
);
create index if not exists plans_player on game.plans(player_id);
create table if not exists game.positions (
  id bigserial primary key, player_id int not null references game.players(id) on delete cascade,
  instrument text not null references game.instruments(id),
  side int not null check (side in (-1,1)), leverage int not null check (leverage >= 1),
  stake double precision not null, qty double precision not null, entry double precision not null,
  income double precision not null default 0, sl double precision, tp double precision,
  opened_at timestamptz not null
);
alter table game.positions add column if not exists paid_at timestamptz;                       -- letzte Ausschüttung
alter table game.positions add column if not exists paid double precision not null default 0;   -- bisher ausgezahlt
create index if not exists positions_player on game.positions(player_id);
create table if not exists game.orders (
  id bigserial primary key, player_id int not null references game.players(id) on delete cascade,
  kind text not null check (kind in ('open','close')),
  instrument text not null references game.instruments(id),
  side int not null, leverage int not null, stake double precision not null default 0,
  fee double precision not null default 0, sl double precision, tp double precision,
  position_id bigint references game.positions(id) on delete cascade,
  fraction double precision, free boolean not null default false, created_at timestamptz not null
);
alter table game.positions add column if not exists plan_id bigint references game.plans(id) on delete set null;
alter table game.orders add column if not exists plan_id bigint references game.plans(id) on delete cascade;
create index if not exists orders_player on game.orders(player_id);
create table if not exists game.trades (
  id bigserial primary key, player_id int not null references game.players(id) on delete cascade,
  ts timestamptz not null, kind text not null, instrument text, side int, leverage int,
  amount double precision, price double precision, pnl double precision
);
create index if not exists trades_player on game.trades(player_id, id desc);
create table if not exists game.snapshots (      -- player_id 0 = Vergleichsindex
  player_id int not null, ts timestamptz not null, total double precision not null,
  primary key (player_id, ts)
);
create table if not exists game.chart_cache (
  key text primary key, ts timestamptz not null, data jsonb not null
);
create table if not exists game.log (id bigserial primary key, ts timestamptz not null default now(), msg text);

-- ---------------------------------------------------------------- Wertpapiere
-- Neue Werte: Zeile ergänzen (Kürzel, ISIN, Name, Kategorie, Unterzeile, max. Hebel, 'eu', null) und Datei erneut ausführen.
-- Aus der Liste gestrichene Werte sind nicht mehr kaufbar, bestehende Positionen laufen weiter.
update game.instruments set active = false where true;
insert into game.instruments (id, feed, name, cat, sub, max_lev, src, ref, invert, sort)
select l.*, cat = 'waehrung', row_number() over () from (values
 ('USD','ZEURZUSD','US-Dollar','waehrung','USD in Euro',30,'kraken',null::double precision),
 ('GBP','EURGBP','Britisches Pfund','waehrung','GBP in Euro',30,'kraken',null),
 ('CHF','EURCHF','Schweizer Franken','waehrung','CHF in Euro',30,'kraken',null),
 ('JPY','EURJPY','Japanischer Yen','waehrung','JPY in Euro',30,'kraken',null),
 ('NVDA','US67066G1040','Nvidia','aktie','USA',10,'eu',131.7459),
 ('AAPL','US0378331005','Apple','aktie','USA',10,'eu',320.3874),
 ('MSFT','US5949181045','Microsoft','aktie','USA',10,'eu',430.5857),
 ('GOOGL','US02079K3059','Alphabet','aktie','USA',10,'eu',270.7897),
 ('AMZN','US0231351067','Amazon','aktie','USA',10,'eu',255.6512),
 ('META','US30303M1027','Meta','aktie','USA',10,'eu',683.2148),
 ('TSLA','US88160R1014','Tesla','aktie','USA',10,'eu',368.6564),
 ('SPCX','US84615Q1031','SpaceX','aktie','USA',10,'eu',144.9382),
 ('AVGO','US11135F1012','Broadcom','aktie','USA',10,'eu',373.924),
 ('AMD','US0079031078','AMD','aktie','USA',10,'eu',456.2313),
 ('INTC','US4581401001','Intel','aktie','USA',10,'eu',54.2665),
 ('MU','US5951121038','Micron','aktie','USA',10,'eu',721.3978),
 ('PLTR','US69608A1088','Palantir','aktie','USA',10,'eu',194.4517),
 ('ORCL','US68389X1054','Oracle','aktie','USA',10,'eu',110.2358),
 ('CRM','US79466L3024','Salesforce','aktie','USA',10,'eu',143.8997),
 ('NFLX','US64110L1061','Netflix','aktie','USA',10,'eu',60.582),
 ('UBER','US90353T1007','Uber','aktie','USA',10,'eu',57.2792),
 ('COIN','US19260Q1076','Coinbase','aktie','USA',10,'eu',91.9068),
 ('BRKB','US0846707026','Berkshire Hathaway','aktie','USA',10,'eu',547.7358),
 ('JPM','US46625H1005','JPMorgan Chase','aktie','USA',10,'eu',289.0999),
 ('GS','US38141G1040','Goldman Sachs','aktie','USA',10,'eu',763.1082),
 ('V','US92826C8394','Visa','aktie','USA',10,'eu',412.3877),
 ('LLY','US5324571083','Eli Lilly','aktie','USA',10,'eu',1243.6658),
 ('JNJ','US4781601046','Johnson & Johnson','aktie','USA',10,'eu',239.68),
 ('PFE','US7170811035','Pfizer','aktie','USA',10,'eu',24.7474),
 ('UNH','US91324P1021','UnitedHealth','aktie','USA',10,'eu',324.0176),
 ('XOM','US30231G1022','ExxonMobil','aktie','USA',10,'eu',148.9334),
 ('CAT','US1491231015','Caterpillar','aktie','USA',10,'eu',548.6527),
 ('BA','US0970231058','Boeing','aktie','USA',10,'eu',150.814),
 ('WMT','US9311421039','Walmart','aktie','USA',10,'eu',115.4098),
 ('COST','US22160K1051','Costco','aktie','USA',10,'eu',979.201),
 ('KO','US1912161007','Coca-Cola','aktie','USA',10,'eu',87.5655),
 ('MCD','US5801351017','McDonald''s','aktie','USA',10,'eu',266.5045),
 ('DIS','US2546871060','Walt Disney','aktie','USA',10,'eu',126.2537),
 ('SAP','DE0007164600','SAP','aktie','Deutschland',10,'eu',189.72),
 ('SIE','DE0007236101','Siemens','aktie','Deutschland',10,'eu',263.55),
 ('ENR','DE000ENER6Y0','Siemens Energy','aktie','Deutschland',10,'eu',136.84),
 ('ALV','DE0008404005','Allianz','aktie','Deutschland',10,'eu',482.6),
 ('MUV2','DE0008430026','Munich Re','aktie','Deutschland',10,'eu',595.8),
 ('DTE','DE0005557508','Deutsche Telekom','aktie','Deutschland',10,'eu',29.17),
 ('RHM','DE0007030009','Rheinmetall','aktie','Deutschland',10,'eu',824.3),
 ('IFX','DE0006231004','Infineon','aktie','Deutschland',10,'eu',49.22),
 ('BMW','DE0005190003','BMW','aktie','Deutschland',10,'eu',62.7),
 ('MBG','DE0007100000','Mercedes-Benz','aktie','Deutschland',10,'eu',39.78),
 ('VOW3','DE0007664039','Volkswagen Vz.','aktie','Deutschland',10,'eu',69.44),
 ('P911','DE000PAG9113','Porsche AG','aktie','Deutschland',10,'eu',47.99),
 ('BAS','DE000BASF111','BASF','aktie','Deutschland',10,'eu',50.15),
 ('BAYN','DE000BAY0017','Bayer','aktie','Deutschland',10,'eu',55.84),
 ('DBK','DE0005140008','Deutsche Bank','aktie','Deutschland',10,'eu',30.52),
 ('CBK','DE000CBK1001','Commerzbank','aktie','Deutschland',10,'eu',33.47),
 ('DHL','DE0005552004','DHL Group','aktie','Deutschland',10,'eu',58.56),
 ('LHA','DE0008232125','Lufthansa','aktie','Deutschland',10,'eu',8.932),
 ('ADS','DE000A1EWWW0','Adidas','aktie','Deutschland',10,'eu',162.65),
 ('ZAL','DE000ZAL1111','Zalando','aktie','Deutschland',10,'eu',26.46),
 ('EOAN','DE000ENAG999','E.ON','aktie','Deutschland',10,'eu',19.21),
 ('RWE','DE0007037129','RWE','aktie','Deutschland',10,'eu',60.5),
 ('TKA','DE0007500001','Thyssenkrupp','aktie','Deutschland',10,'eu',10.74),
 ('EBS','AT0000652011','Erste Group','aktie','Österreich',10,'eu',105.1),
 ('OMV','AT0000743059','OMV','aktie','Österreich',10,'eu',69.5),
 ('VOE','AT0000937503','Voestalpine','aktie','Österreich',10,'eu',34.84),
 ('VER','AT0000746409','Verbund','aktie','Österreich',10,'eu',67.3),
 ('ASML','NL0010273215','ASML','aktie','Niederlande',10,'eu',1262.2),
 ('AIR','NL0000235190','Airbus','aktie','Frankreich',10,'eu',210.4),
 ('MC','FR0000121014','LVMH','aktie','Frankreich',10,'eu',372.3),
 ('OR','FR0000120321','L''Oréal','aktie','Frankreich',10,'eu',453.75),
 ('TTE','FR0000120271','TotalEnergies','aktie','Frankreich',10,'eu',79.03),
 ('NOVO','DK0062498333','Novo Nordisk','aktie','Dänemark',10,'eu',36.75),
 ('NESN','CH0038863350','Nestlé','aktie','Schweiz',10,'eu',94.02),
 ('NOVN','CH0012005267','Novartis','aktie','Schweiz',10,'eu',141.62),
 ('UBSG','CH0244767585','UBS','aktie','Schweiz',10,'eu',40.94),
 ('SHEL','GB00BP6MXD84','Shell','aktie','Großbritannien',10,'eu',45.67),
 ('AZN','GB0009895292','AstraZeneca','aktie','Großbritannien',10,'eu',165.61),
 ('HSBA','GB0005405286','HSBC','aktie','Großbritannien',10,'eu',14.56),
 ('SAN','ES0113900J37','Banco Santander','aktie','Spanien',10,'eu',10.634),
 ('ITX','ES0148396007','Inditex (Zara)','aktie','Spanien',10,'eu',59.44),
 ('ENEL','IT0003128367','Enel','aktie','Italien',10,'eu',10.078),
 ('RACE','NL0011585146','Ferrari','aktie','Italien',10,'eu',385.35),
 ('UCG','IT0005239360','UniCredit','aktie','Italien',10,'eu',81.77),
 ('SPOT','LU1778762911','Spotify','aktie','Schweden',10,'eu',573.2972),
 ('TSM','US8740391003','TSMC (ADR)','aktie','Taiwan',10,'eu',327.3297),
 ('BABA','US01609W1027','Alibaba (ADR)','aktie','China',10,'eu',79.6407),
 ('TM','JP3633400001','Toyota','aktie','Japan',10,'eu',20.7756),
 ('SONY','JP3435000009','Sony','aktie','Japan',10,'eu',24.6819),
 ('MELI','US58733R1023','MercadoLibre','aktie','Argentinien',10,'eu',1419.6856),
 ('EUNL','IE00B4L5Y983','MSCI World','index','ETF, weltweit',20,'eu',null),
 ('VWCE','IE00BK5BQT80','FTSE All-World','index','ETF, weltweit',20,'eu',null),
 ('SXR8','IE00B5BMR087','S&P 500','index','ETF, USA',20,'eu',null),
 ('SXRV','IE00B53SZB19','Nasdaq 100','index','ETF, USA',20,'eu',null),
 ('ZPRR','IE00BJ38QD84','Russell 2000','index','ETF, USA Nebenwerte',20,'eu',null),
 ('EXS1','DE0005933931','DAX','index','ETF, Deutschland',20,'eu',null),
 ('EXS3','DE0005933923','MDAX','index','ETF, Deutschland',20,'eu',null),
 ('SXRT','IE00B53L3W79','Euro Stoxx 50','index','ETF, Eurozone',20,'eu',null),
 ('XSX6','LU0328475792','Stoxx Europe 600','index','ETF, Europa',20,'eu',null),
 ('XB4A','LU0659579063','ATX','index','ETF, Österreich',20,'eu',null),
 ('IS3N','IE00BKM4GZ66','Schwellenländer','index','ETF, MSCI EM IMI',20,'eu',null),
 ('SXR5','IE00B4L5YX21','Japan','index','ETF, MSCI Japan IMI',20,'eu',null),
 ('XCS6','LU0514695690','China','index','ETF, MSCI China',20,'eu',null),
 ('QDV5','IE00BZCQB185','Indien','index','ETF, MSCI India',20,'eu',null),
 ('XMBR','LU0292109344','Brasilien','index','ETF, MSCI Brazil',20,'eu',null),
 ('VVSM','IE00BMC38736','Halbleiter','index','ETF, Branche',20,'eu',null),
 ('EXHB','DE0006289473','Bundesanleihen kurz','anleihe','Deutschland, rund 2 J.',20,'eu',null),
 ('EXHA','DE0006289465','Bundesanleihen gesamt','anleihe','Deutschland, alle Laufzeiten',20,'eu',null),
 ('EXHD','DE0006289499','Bundesanleihen mittel','anleihe','Deutschland, rund 5–10 J.',20,'eu',null),
 ('EXX6','DE000A0D8Q31','Bundesanleihen lang','anleihe','Deutschland, ab 10 J.',20,'eu',null),
 ('EUNH','IE00B4WXJJ64','Euro-Staatsanleihen','anleihe','Eurozone, alle Laufzeiten',20,'eu',null),
 ('IBCA','IE00B14X4Q57','Euro-Staatsanleihen kurz','anleihe','Eurozone, 1–3 J.',20,'eu',null),
 ('IBCL','IE00B1FZS913','Euro-Staatsanleihen lang','anleihe','Eurozone, 15–30 J.',20,'eu',null),
 ('XEIN','LU0290358224','Inflationsindexierte Euro-Anleihen','anleihe','Eurozone, Linker',20,'eu',null),
 ('IS0M','IE00B7LW6Y90','Italienische Staatsanleihen','anleihe','Italien, alle Laufzeiten',20,'eu',null),
 ('IUSU','IE00B14X4S71','US-Treasuries 1–3 Jahre','anleihe','USA, kurz',20,'eu',null),
 ('IUSM','IE00B1FZS798','US-Treasuries 7–10 Jahre','anleihe','USA, mittel',20,'eu',null),
 ('IS04','IE00BSKRJZ44','US-Treasuries 20+ Jahre','anleihe','USA, lang',20,'eu',null),
 ('IUST','IE00B1FZSC47','US-Inflationsanleihen (TIPS)','anleihe','USA, inflationsindexiert',20,'eu',null),
 ('IUS7','IE00B2NPKV68','Schwellenländer-Anleihen','anleihe','Staatsanleihen in US-Dollar',20,'eu',null),
 ('GOLD','DE000A0S9GB0','Gold','rohstoff','Xetra-Gold, 1 Gramm',20,'eu',null),
 ('SILBER','JE00B1VS3333','Silber','rohstoff','WisdomTree Physical Silver',10,'eu',null),
 ('PLATIN','JE00B1VS2W53','Platin','rohstoff','WisdomTree Physical Platinum',10,'eu',null),
 ('PALLAD','JE00B1VS3002','Palladium','rohstoff','WisdomTree Physical Palladium',10,'eu',null),
 ('KUPFER','GB00B15KXQ89','Kupfer','rohstoff','WisdomTree Copper',10,'eu',null),
 ('WTI','GB00B15KXV33','Rohöl WTI','rohstoff','WisdomTree WTI Crude Oil',10,'eu',null),
 ('BRENT','JE00B78CGV99','Rohöl Brent','rohstoff','WisdomTree Brent Crude Oil',10,'eu',null),
 ('GAS','JE00BN7KB334','Erdgas','rohstoff','WisdomTree Natural Gas',10,'eu',null),
 ('CO2','JE00BP2PWW32','CO₂-Zertifikate','rohstoff','WisdomTree Carbon',10,'eu',null),
 ('WEIZEN','JE00BN7KB664','Weizen','rohstoff','WisdomTree Wheat',10,'eu',null),
 ('MAIS','GB00B15KXS04','Mais','rohstoff','WisdomTree Corn',10,'eu',null),
 ('SOJA','GB00B15KY542','Sojabohnen','rohstoff','WisdomTree Soybeans',10,'eu',null),
 ('ZUCKER','GB00B15KY658','Zucker','rohstoff','WisdomTree Sugar',10,'eu',null),
 ('BTC','XXBTZEUR','Bitcoin','krypto','Kryptowährung',5,'kraken',null),
 ('ETH','XETHZEUR','Ethereum','krypto','Kryptowährung',5,'kraken',null),
 ('XRP','XXRPZEUR','XRP','krypto','Kryptowährung',5,'kraken',null),
 ('BNB','BNBEUR','BNB','krypto','Kryptowährung',5,'kraken',null),
 ('SOL','SOLEUR','Solana','krypto','Kryptowährung',5,'kraken',null),
 ('DOGE','XDGEUR','Dogecoin','krypto','Kryptowährung',5,'kraken',null),
 ('ADA','ADAEUR','Cardano','krypto','Kryptowährung',5,'kraken',null),
 ('LINK','LINKEUR','Chainlink','krypto','Kryptowährung',5,'kraken',null),
 ('AVAX','AVAXEUR','Avalanche','krypto','Kryptowährung',5,'kraken',null),
 ('LTC','XLTCZEUR','Litecoin','krypto','Kryptowährung',5,'kraken',null)
) as l (id, feed, name, cat, sub, max_lev, src, ref)
on conflict (id) do update set feed = excluded.feed, invert = excluded.invert, name = excluded.name, cat = excluded.cat,
  sub = excluded.sub, max_lev = excluded.max_lev, src = excluded.src, ref = excluded.ref, sort = excluded.sort, active = true;

-- Künstliche Ausschüttungen: Kürzel, Prozent pro Jahr, Abstand in Monaten. Grobe, von Hand gesetzte Werte.
-- Nur für Fonds, die auch in echt ausschütten: Bei thesaurierenden steckt der Ertrag schon im Kurs und würde doppelt zählen.
update game.instruments set yield = 0 where true;
update game.instruments i set yield = a.pct / 100, pay_months = a.m from (values
  ('EXHB',2.2,1), ('EXHA',1.8,1), ('EXHD',2.2,1), ('EXX6',2.0,1), ('EUNH',2.5,1), ('IBCA',2.2,1),
  ('IBCL',3.9,1), ('IS0M',3.2,1), ('IUSU',3.9,1), ('IUSM',3.9,1), ('IS04',4.4,1), ('IUS7',5.5,1),
  ('AAPL',0.4,3), ('MSFT',0.8,3), ('GOOGL',0.3,3), ('META',0.3,3), ('AVGO',0.7,3), ('ORCL',1.7,3),
  ('CRM',1.1,3), ('JPM',2.0,3), ('GS',2.0,3), ('V',0.6,3), ('LLY',0.5,3), ('JNJ',2.1,3),
  ('PFE',6.5,3), ('UNH',2.5,3), ('XOM',2.6,3), ('CAT',1.0,3), ('WMT',0.8,3), ('COST',0.5,3),
  ('KO',2.2,3), ('MCD',2.6,3), ('DIS',1.1,3), ('SAP',1.3,3), ('SIE',2.0,3), ('ALV',3.5,3),
  ('MUV2',3.5,3), ('DTE',3.4,3), ('IFX',0.7,3), ('BMW',6.0,3), ('MBG',7.0,3), ('VOW3',7.0,3),
  ('P911',2.0,3), ('BAS',4.5,3), ('DBK',3.0,3), ('CBK',2.5,3), ('DHL',3.2,3), ('LHA',3.5,3),
  ('EOAN',3.0,3), ('RWE',2.0,3), ('EBS',3.0,3), ('OMV',6.0,3), ('VOE',2.0,3), ('VER',4.0,3),
  ('ASML',0.6,3), ('AIR',1.5,3), ('MC',3.5,3), ('OR',1.6,3), ('TTE',4.7,3), ('NOVO',4.5,3),
  ('NESN',3.5,3), ('NOVN',2.8,3), ('UBSG',2.2,3), ('SHEL',3.3,3), ('AZN',1.7,3), ('HSBA',5.0,3),
  ('SAN',2.2,3), ('ITX',2.8,3), ('ENEL',4.7,3), ('RACE',0.9,3), ('UCG',4.0,3), ('TSM',1.0,3),
  ('BABA',1.5,3), ('TM',3.0,3), ('SONY',0.6,3)
) as a (id, pct, m) where i.id = a.id;
-- Schon geplante Käufe der drei ausgetauschten Fonds umhängen
update game.orders o set instrument = m.neu from (values ('DBXN','EUNH'), ('DBXP','IBCA'), ('DBXG','IBCL')) as m (alt, neu)
  where o.instrument = m.alt and o.kind = 'open';

-- ============================================================================
--  Kurse
-- ============================================================================
create or replace function game.t() returns timestamptz language sql stable as
$$ select now() + time_offset from game.settings $$;

drop function if exists game.http_json(text, int);
create or replace function game.http_json(p_url text, p_timeout_ms int, p_body jsonb default null, p_key text default null) returns jsonb
language plpgsql set search_path = game, extensions, pg_temp as $$
declare st int; body text; err text; hd http_header[] := array[http_header('Accept', 'application/json')];
begin
  if p_key is not null then hd := hd || http_header('Authorization', 'Bearer ' || p_key); end if;
  begin
    perform http_set_curlopt('CURLOPT_TIMEOUT_MS', p_timeout_ms::text);
    if p_body is null then
      select r.status, r.content into st, body from http(('GET', p_url, hd, null, null)::http_request) r;
    else
      select r.status, r.content into st, body from http(('POST', p_url, hd, 'application/json', p_body::text)::http_request) r;
    end if;
    if st = 200 then return body::jsonb; end if;
    err := 'HTTP ' || coalesce(st::text, '?') || ' ' || left(coalesce(body, ''), 150);
  exception when query_canceled then raise;
            when others then err := sqlerrm;
  end;
  insert into log(msg) values (left(coalesce(err, '?') || ' bei ' || p_url, 400));
  return null;
end $$;

-- Aktiensplit: aus 1 Stück werden p_factor Stück. select game.split('NVDA', 10);
create or replace function game.split(p_id text, p_factor double precision) returns text
language plpgsql set search_path = game, pg_temp as $$
declare p record; n int := 0;
begin
  if p_factor is null or not (p_factor > 0 and p_factor < 10000) then raise exception 'Faktor ungültig'; end if;
  for p in update positions set qty = qty * p_factor, entry = entry / p_factor where instrument = p_id returning * loop
    insert into trades(player_id, ts, kind, instrument, side, leverage, amount) values (p.player_id, t(), 'split', p_id, p.side, p.leverage, p_factor);
    n := n + 1;
  end loop;
  update quotes set price = price / p_factor, prev = prev / p_factor, eur = eur / p_factor, hold_since = null where id = p_id;
  insert into log(msg) values ('Aktiensplit ' || p_id || ' x' || p_factor);
  return n || ' Positionen angepasst';
end $$;

-- Gegen Tricks am echten Dividendentag: belastet Shorts der letzten 14 Tage mit der echten Dividende (Euro je Stück).
-- Alle anderen sind über die künstliche Ausschüttung abgedeckt. select game.dividende('ALV', 17.10);
create or replace function game.dividende(p_id text, p_eur double precision) returns text
language plpgsql set search_path = game, pg_temp as $$
declare p record; n int := 0;
begin
  if p_eur is null or not (p_eur > 0) or p_eur > (select eur * 0.3 from quotes where id = p_id) then raise exception 'Betrag unplausibel'; end if;
  for p in update positions set income = income - qty * p_eur where instrument = p_id and side = -1 and opened_at > t() - interval '14 days' returning * loop
    insert into trades(player_id, ts, kind, instrument, side, leverage, amount) values (p.player_id, t(), 'dividende', p_id, p.side, p.leverage, -p.qty * p_eur);
    n := n + 1;
  end loop;
  return n || ' Short-Positionen belastet';
end $$;

-- Einen angehaltenen Kurs als echt bestätigen. select game.kurs_ok('NVDA');
create or replace function game.kurs_ok(p_id text) returns void language sql set search_path = game, pg_temp as
$$ update quotes set hold_since = '-infinity' where id = p_id $$;

create or replace function game.set_quote(p_id text, px double precision, pc double precision, mt timestamptz) returns int
language plpgsql set search_path = game, pg_temp as $$
declare i instruments; q quotes; r double precision; k int; now_ timestamptz := t();
begin
  if px is null or mt is null or not (px > 0) or px = 'Infinity' then return 0; end if;
  select * into i from instruments where id = p_id;
  select * into q from quotes where id = p_id;
  if q.id is null and i.ref is not null and abs(px / i.ref - 1) > 0.4 then
    update instruments set active = false where id = p_id;
    insert into log(msg) values ('Kurs ' || px || ' passt nicht zu ' || i.name || ' (erwartet etwa ' || i.ref || '), Wert abgeschaltet. ISIN prüfen: ' || i.feed);
    return 0;
  end if;
  if mt > now_ + interval '5 minutes' then return 0; end if;
  if q.id is not null and mt < q.market_time then update quotes set updated_at = now_ where id = p_id; return 1; end if;
  -- Sprung um etwa die Hälfte oder mehr zwischen zwei Abrufen: Aktiensplit oder echter Absturz?
  if q.id is not null and i.src = 'eu' and coalesce(q.hold_since, now_) <> '-infinity' then
    r := px / q.price;
    if r < 0.55 or r > 1.8 then
      k := round(case when r < 1 then 1 / r else r end);
      if k >= 3 and abs((case when r < 1 then 1 / r else r end) / k - 1) < 0.07 then
        perform split(p_id, case when r < 1 then k else 1.0 / k end);
      elsif coalesce(q.hold_since, now_) > now_ - interval '24 hours' then
        if q.hold_since is null then insert into log(msg) values ('Kurs angehalten: ' || i.name || ' von ' || q.price || ' auf ' || px || '. Bitte game.split oder game.kurs_ok aufrufen.'); end if;
        update quotes set hold_since = coalesce(hold_since, now_), updated_at = now_ where id = p_id;
        return 1;
      end if;
    end if;
  end if;
  insert into quotes (id, price, prev, currency, eur, market_time, updated_at) values (p_id, px, coalesce(pc, px), 'EUR', px, mt, now_)
    on conflict (id) do update set price = excluded.price, prev = coalesce(pc, quotes.prev), currency = 'EUR', eur = excluded.eur,
      market_time = excluded.market_time, updated_at = excluded.updated_at, hold_since = null;
  return 1;
end $$;

create or replace function game.refresh_quotes() returns int
language plpgsql set search_path = game, extensions, pg_temp as $$
declare s settings; j jsonb; x record; n int := 0; parts text[]; pr text;
begin
  select * into s from settings;
  -- Krypto und Währungen: Kraken, in Echtzeit
  select array_agg(feed order by sort) into parts from instruments where src = 'kraken' and (active or id in (select instrument from positions));
  j := http_json(s.kraken_url || '/Ticker?pair=' || array_to_string(parts, ','), 6000);
  if j is not null and j->'result' is null then      -- ein gestrichenes Paar lässt die ganze Abfrage scheitern
    insert into log(msg) values (left('Kraken: ' || (j->>'error'), 200));
    j := '{"result":{}}';
    foreach pr in array parts loop
      j := jsonb_set(j, '{result}', (j->'result') || coalesce(http_json(s.kraken_url || '/Ticker?pair=' || pr, 3000)->'result', '{}'));
    end loop;
  end if;
  for x in select i.id, i.invert, (r.value #>> '{c,0}')::double precision p, (r.value->>'o')::double precision o
           from jsonb_each(coalesce(j->'result', '{}')) r join instruments i on i.feed = r.key and i.src = 'kraken' loop
    if x.p > 0 then n := n + set_quote(x.id, case when x.invert then 1 / x.p else x.p end,
      case when x.o > 0 then case when x.invert then 1 / x.o else x.o end end, t()); end if;
  end loop;
  -- Alles andere: Sparcero, gehandelte Kurse europäischer Börsen in Euro, 15 Minuten verzögert
  if s.api_key = '' then insert into log(msg) values ('Es fehlt der Sparcero-Schlüssel in game.settings.api_key'); return n; end if;
  j := http_json(s.eu_url || '/last-prices-pc/', 12000, jsonb_build_object('isins',
    (select jsonb_agg(feed) from instruments where src = 'eu' and (active or id in (select instrument from positions)))), s.api_key);
  for x in
    with v as (
      select i.id, (m.value #>> '{EUR,p}')::double precision p, to_timestamp((m.value #>> '{EUR,t}')::double precision) at,
             (m.value #>> '{EUR,pcp}')::double precision pcp
      from jsonb_each(coalesce(j, '{}')) r join instruments i on i.feed = r.key and i.src = 'eu'
           cross join lateral jsonb_each(case when jsonb_typeof(r.value) = 'object' then r.value else '{}' end) m
      where m.key in ('XETR','TGAT','LSSI','XMUN','XSTU','XFRA') and m.value #>> '{EUR,p}' is not null),
    w as (select *, max(at) over (partition by id) latest from v where p > 0),
    med as (select id, percentile_cont(0.5) within group (order by p) mid from w where at > latest - interval '30 minutes' group by id)
    -- jüngster Handel gewinnt, einzelne Ausreißer eines Handelsplatzes fallen heraus
    select distinct on (w.id) w.id, w.p, w.pcp, w.at from w join med using (id)
    order by w.id, (abs(w.p / mid - 1) < 0.03) desc, w.at desc
  loop
    n := n + set_quote(x.id, x.p, x.pcp, x.at);
  end loop;
  return n;
end $$;

-- ============================================================================
--  Spiellogik
-- ============================================================================
create or replace function game.years(a timestamptz, b timestamptz) returns double precision language sql immutable as
$$ select greatest(0, extract(epoch from b - a)) / 31536000.0 $$;

-- Aufgelaufene Finanzierungskosten einer Position
create or replace function game.fin(p game.positions) returns double precision language sql stable as $$
  select p.stake * game.years(p.opened_at, least(game.t(), s.end_at)) *
         case when p.side = 1 then (p.leverage - 1) * s.fin_rate else p.leverage * s.short_fee end
  from game.settings s $$;

-- Seit der letzten Zahlung aufgelaufene Ausschüttung (wie Stückzinsen). Long bekommt sie, short zahlt sie.
create or replace function game.accrued(p game.positions, p_eur double precision) returns double precision language sql stable as $$
  select p.side * p.qty * p_eur * i.yield * game.years(coalesce(p.paid_at, p.opened_at), least(game.t(), s.end_at))
  from game.instruments i, game.settings s where i.id = p.instrument $$;

-- Aktueller Wert einer Position in Euro. Nie unter null: mehr als der Einsatz kann nicht verloren gehen.
create or replace function game.equity(p game.positions, p_eur double precision) returns double precision language sql stable as
$$ select greatest(0, p.stake + p.side * p.qty * (p_eur - p.entry) + p.income - game.fin(p) + game.accrued(p, p_eur)) $$;

create or replace function game.settle_cash(p_player int) returns void
language plpgsql set search_path = game, pg_temp as $$
declare s settings; z double precision; pl players;
begin
  select * into s from settings;
  select * into pl from players where id = p_player for update;
  z := pl.cash * s.cash_rate * years(greatest(pl.cash_ts, s.start_at), least(t(), s.end_at));
  update players set cash = cash + z, interest = interest + z, cash_ts = t() where id = p_player;
end $$;

create or replace function game.total(p_player int) returns double precision language sql stable as $$
  select pl.cash * (1 + s.cash_rate * game.years(greatest(pl.cash_ts, s.start_at), least(game.t(), s.end_at)))
    + coalesce((select sum(o.stake + o.fee) from game.orders o where o.player_id = pl.id and o.kind = 'open'), 0)
    + coalesce((select sum(game.equity(p, q.eur)) from game.positions p join game.quotes q on q.id = p.instrument
                where p.player_id = pl.id), 0)
  from game.players pl, game.settings s where pl.id = p_player $$;

-- Ist der Markt offen und der Kurs frisch genug, um sofort auszuführen?
create or replace function game.is_live(q game.quotes) returns boolean language sql stable as $$
  select q.eur is not null and q.hold_since is null
     and q.market_time > game.t() - s.max_quote_age and q.updated_at > game.t() - interval '10 minutes'
  from game.settings s $$;

create or replace function game.fill_open(o game.orders, p_eur double precision) returns void
language plpgsql set search_path = game, pg_temp as $$
declare px double precision; s settings; p positions; n double precision;
begin
  select * into s from settings;
  px := p_eur * (1 + case when o.free then 0 else o.side * s.spread end);
  if o.plan_id is not null then
    insert into trades(player_id, ts, kind, instrument, side, leverage, amount, price) values (o.player_id, t(), 'sparplan', o.instrument, 1, 1, o.stake, px);
    delete from orders where id = o.id;
    select * into p from positions where plan_id = o.plan_id order by id limit 1 for update;
    n := o.stake / px;
    if found then
      -- Aufstocken: Durchschnittskurs bilden, bereits aufgelaufene Ausschüttung bleibt genau erhalten
      update positions set stake = stake + o.stake, qty = qty + n, entry = (stake + o.stake) / (qty + n),
        paid_at = t() - (t() - coalesce(paid_at, opened_at)) * (qty / (qty + n)) where id = p.id;
    else
      insert into positions(player_id, instrument, side, leverage, stake, qty, entry, opened_at, plan_id)
        values (o.player_id, o.instrument, 1, 1, o.stake, n, px, t(), o.plan_id);
    end if;
    return;
  end if;
  insert into positions(player_id, instrument, side, leverage, stake, qty, entry, sl, tp, opened_at)
    values (o.player_id, o.instrument, o.side, o.leverage, o.stake, o.stake * o.leverage / px, px, o.sl, o.tp, t());
  insert into trades(player_id, ts, kind, instrument, side, leverage, amount, price)
    values (o.player_id, t(), 'eroeffnet', o.instrument, o.side, o.leverage, o.stake, px);
  delete from orders where id = o.id;
end $$;

create or replace function game.close_position(p_id bigint, p_fraction double precision, p_eur double precision,
  p_kind text) returns double precision language plpgsql set search_path = game, pg_temp as $$
declare p positions; s settings; f double precision := least(1, p_fraction); v double precision; fee double precision;
        px double precision; free boolean := p_kind in ('totalverlust','spielende');
begin
  select * into s from settings;
  select * into p from positions where id = p_id for update;
  if not found then return 0; end if;
  if f > 0.999 then f := 1; end if;
  px := p_eur * (1 - case when free then 0 else p.side * s.spread end);
  v := equity(p, px) * f;
  fee := case when free then 0 else least(v, s.order_fee) end;
  perform settle_cash(p.player_id);
  update players set cash = cash + v - fee where id = p.player_id;
  insert into trades(player_id, ts, kind, instrument, side, leverage, amount, price, pnl)
    values (p.player_id, t(), p_kind, p.instrument, p.side, p.leverage, v - fee, px, v - fee - p.stake * f);
  if f = 1 then
    delete from positions where id = p.id;
  else
    update positions set stake = stake * (1 - f), qty = qty * (1 - f), income = income * (1 - f), paid = paid * (1 - f) where id = p.id;
    delete from orders where position_id = p.id;
  end if;
  return v - fee;
end $$;

-- Zahlt fällige Ausschüttungen eines Spielers aus, jeweils zum Monats- oder Quartalsbeginn
create or replace function game.pay_out(p_player int) returns void
language plpgsql set search_path = game, pg_temp as $$
declare x record; a double precision; zone constant text := 'Europe/Berlin';
begin
  for x in select p as pos, q.eur, i.cat from positions p join quotes q on q.id = p.instrument join instruments i on i.id = p.instrument
           where p.player_id = p_player and i.yield > 0 and q.eur is not null and q.hold_since is null
             and coalesce(p.paid_at, p.opened_at) < date_trunc(case when i.pay_months = 1 then 'month' else 'quarter' end, t(), zone) loop
    a := accrued(x.pos, x.eur);
    if (x.pos).side = 1 then
      a := least(a, equity(x.pos, x.eur));
      perform settle_cash(p_player);
      update players set cash = cash + a where id = p_player;
      update positions set paid = paid + a, paid_at = t() where id = (x.pos).id;
    else
      update positions set income = income + a, paid = paid + a, paid_at = t() where id = (x.pos).id;
    end if;
    insert into trades(player_id, ts, kind, instrument, side, leverage, amount)
      values (p_player, t(), case when x.cat = 'anleihe' then 'zins' else 'dividende' end, (x.pos).instrument, (x.pos).side, (x.pos).leverage, a);
  end loop;
end $$;

-- Nächster Termin eines Sparplans, jeweils 10 Uhr: montags, am 1. und 15. oder am 1. des Monats
create or replace function game.next_run(p_every text, p_after timestamptz) returns timestamptz language sql stable as $$
  select min(x) from (
    select ((p_after at time zone 'Europe/Berlin')::date + d + time '10:00') at time zone 'Europe/Berlin' x,
           (p_after at time zone 'Europe/Berlin')::date + d tag from generate_series(0, 40) d) y
  where x > p_after and case p_every when 'woche' then extract(isodow from tag) = 1
    when 'zweimal' then extract(day from tag) in (1, 15) else extract(day from tag) = 1 end $$;

-- Fällige Sparpläne eines Spielers: legt gebührenfreie Orders an, ausgeführt zum nächsten Kurs
create or replace function game.run_plans(p_player int) returns void
language plpgsql set search_path = game, pg_temp as $$
declare x plans; c double precision;
begin
  for x in select * from plans where player_id = p_player and next_at <= t() order by id loop
    perform settle_cash(p_player);
    select cash into c from players where id = p_player;
    if c >= x.amount and exists (select 1 from instruments i join quotes q on q.id = i.id where i.id = x.instrument and i.active) then
      update players set cash = cash - x.amount where id = p_player;
      insert into orders(player_id, kind, instrument, side, leverage, stake, free, created_at, plan_id)
        values (p_player, 'open', x.instrument, 1, 1, x.amount, true, t(), x.id);
    else
      insert into trades(player_id, ts, kind, instrument, amount) values (p_player, t(), 'sparplan_aus', x.instrument, x.amount);
    end if;
    update plans set next_at = next_run(x.every, t()) where id = x.id;
  end loop;
end $$;

-- Läuft jede Minute: Kurse holen, Orders ausführen, Stops prüfen, Verlauf speichern
create or replace function game.tick() returns text
language plpgsql set search_path = game, extensions, pg_temp as $$
declare s settings; now_ timestamptz; n int; pl int; o record; p record; e double precision; h timestamptz; b double precision;
begin
  if not pg_try_advisory_xact_lock(20270101) then return 'läuft bereits'; end if;
  select * into s from settings;
  if s.ended then return 'Spiel beendet'; end if;
  n := refresh_quotes();
  now_ := t();
  update settings set last_tick = now_ where only_row;
  if now_ < s.start_at then return n || ' Kurse geladen, Spiel startet am ' || to_char(s.start_at at time zone 'Europe/Berlin', 'DD.MM.YYYY'); end if;

  -- Vergleichsindex: kauft zum ersten Kurs nach Spielstart
  if s.bench_entry is null then
    update settings set bench_entry = q.eur from quotes q
      where q.id = settings.benchmark and q.market_time > settings.start_at and q.eur is not null;
  end if;
  insert into snapshots select 0, s.start_at, s.start_cash on conflict do nothing;

  h := date_trunc('hour', now_);
  for pl in select id from players order by id loop
    begin
      perform 1 from players where id = pl for update;
      insert into snapshots select id, greatest(created_at, s.start_at), s.start_cash from players where id = pl
        on conflict do nothing;
      if now_ < s.end_at then
        perform run_plans(pl);
        for o in select o1 as ord, q.eur from orders o1 join quotes q on q.id = o1.instrument
                 where o1.player_id = pl and q.eur is not null and q.hold_since is null
                   and q.market_time > greatest(o1.created_at, s.start_at) order by o1.id loop
          if (o.ord).kind = 'open' then perform fill_open(o.ord, o.eur);
          else perform close_position((o.ord).position_id, (o.ord).fraction, o.eur, 'geschlossen'); end if;
        end loop;
      end if;
      for p in select p1 as pos, q.eur from positions p1 join quotes q on q.id = p1.instrument
               where p1.player_id = pl and q.eur is not null and q.hold_since is null loop
        e := equity(p.pos, p.eur);
        if e <= 0 then perform close_position((p.pos).id, 1, p.eur, 'totalverlust');
        elsif now_ >= s.end_at then perform close_position((p.pos).id, 1, p.eur, 'spielende');
        elsif (p.pos).sl is not null and e <= (p.pos).stake * (1 - (p.pos).sl) then perform close_position((p.pos).id, 1, p.eur, 'stop-loss');
        elsif (p.pos).tp is not null and e >= (p.pos).stake * (1 + (p.pos).tp) then perform close_position((p.pos).id, 1, p.eur, 'take-profit');
        end if;
      end loop;
      if now_ >= s.end_at then
        update players set cash = cash + coalesce((select sum(stake + fee) from orders where player_id = pl and kind = 'open'), 0) where id = pl;
        delete from orders where player_id = pl;
        perform settle_cash(pl);
        insert into snapshots values (pl, s.end_at, total(pl)) on conflict (player_id, ts) do update set total = excluded.total;
      else
        perform pay_out(pl);
        insert into snapshots select pl, h, total(pl) where h > greatest(s.start_at, (select created_at from players where id = pl)) on conflict do nothing;
      end if;
    exception when others then
      insert into log(msg) values (left('Spieler ' || pl || ': ' || sqlerrm, 400));
    end;
  end loop;
  b := bench_total();
  if now_ >= s.end_at then
    insert into snapshots values (0, s.end_at, b) on conflict do nothing;
    if not exists (select 1 from positions) then update settings set ended = true where only_row; end if;
  elsif h > s.start_at then
    insert into snapshots values (0, h, b) on conflict do nothing;
  end if;
  return n || ' Kurse geladen';
end $$;

create or replace function game.bench_total() returns double precision language sql stable as $$
  select case when s.ended then (select total from game.snapshots where player_id = 0 order by ts desc limit 1)
              when s.bench_entry is null then s.start_cash
              else s.start_cash * q.eur / s.bench_entry end
  from game.settings s left join game.quotes q on q.id = s.benchmark $$;

-- ============================================================================
--  Hilfsfunktionen für die API
-- ============================================================================
create or replace function game.phase() returns text language sql stable as $$
  select case when ended or game.t() >= end_at then 'ende' when game.t() < start_at then 'aufbau' else 'spiel' end from game.settings $$;
create or replace function game.hash(x text) returns text language sql immutable as
$$ select encode(sha256(convert_to(x, 'UTF8')), 'hex') $$;
create or replace function game.err(m text) returns jsonb language sql immutable as $$ select jsonb_build_object('error', m) $$;
create or replace function game.me(p_token text) returns int language sql stable as
$$ select player_id from game.sessions where token_hash = game.hash(p_token) $$;
create or replace function game.ep(x timestamptz) returns bigint language sql immutable as $$ select extract(epoch from x)::bigint $$;

create or replace function game.new_session(p_player int) returns jsonb language plpgsql set search_path = game, pg_temp as $$
declare tok text := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
begin
  insert into sessions(token_hash, player_id) values (hash(tok), p_player);
  return jsonb_build_object('token', tok, 'id', p_player);
end $$;

create or replace function game.portfolio(p_player int, p_private boolean) returns jsonb language sql stable as $$
  select jsonb_build_object('id', pl.id, 'name', pl.name, 'total', game.total(pl.id),
    'cash', pl.cash * (1 + s.cash_rate * game.years(greatest(pl.cash_ts, s.start_at), least(game.t(), s.end_at))),
    'reserved', coalesce((select sum(stake + fee) from game.orders where player_id = pl.id and kind = 'open'), 0),
    'interest', pl.interest + pl.cash * s.cash_rate * game.years(greatest(pl.cash_ts, s.start_at), least(game.t(), s.end_at)),
    'pin', pl.pin_hash is not null,
    'positions', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'i', p.instrument, 'side', p.side, 'lev', p.leverage,
        'stake', p.stake, 'qty', p.qty, 'entry', p.entry, 'eur', q.eur, 'value', game.equity(p, q.eur), 'income', p.income,
        'fin', game.fin(p), 'acc', game.accrued(p, q.eur), 'paid', p.paid, 'plan', p.plan_id is not null, 'sl', p.sl, 'tp', p.tp, 'at', game.ep(p.opened_at),
        'closing', exists (select 1 from game.orders o where o.position_id = p.id)) order by game.equity(p, q.eur) desc, p.id)
      from game.positions p join game.quotes q on q.id = p.instrument where p.player_id = pl.id), '[]'),
    'orders', case when p_private then coalesce((select jsonb_agg(jsonb_build_object('id', o.id, 'kind', o.kind, 'i', o.instrument, 'side', o.side,
        'lev', o.leverage, 'stake', o.stake, 'sl', o.sl, 'tp', o.tp, 'pos', o.position_id, 'fraction', o.fraction, 'plan', o.plan_id is not null,
        'at', game.ep(o.created_at)) order by o.stake desc, o.id)
      from game.orders o where o.player_id = pl.id), '[]') else '[]'::jsonb end,
    'plans', case when p_private then coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'i', x.instrument, 'amount', x.amount,
        'every', x.every, 'next', game.ep(x.next_at)) order by x.id) from game.plans x where x.player_id = pl.id), '[]') else '[]'::jsonb end)
  from game.players pl, game.settings s where pl.id = p_player $$;

-- ============================================================================
--  API – nur diese Funktionen kann der Browser aufrufen
-- ============================================================================
create or replace function public.bs_state(p_token text default null) returns jsonb
language sql stable security definer set search_path = game, pg_temp as $$
  select jsonb_build_object('now', ep(t()), 'start', ep(s.start_at), 'end', ep(s.end_at), 'phase', phase(),
    'tick', ep(s.last_tick), 'code', s.invite_code <> '',
    'cfg', jsonb_build_object('cash', s.start_cash, 'cashRate', s.cash_rate, 'finRate', s.fin_rate, 'shortFee', s.short_fee,
       'fee', s.order_fee, 'spread', s.spread, 'minStake', s.min_stake, 'age', extract(epoch from s.max_quote_age) / 60),
    'runs', (select jsonb_object_agg(e, ep(next_run(e, greatest(t(), s.start_at)))) from unnest(array['woche','zweimal','monat']) e),
    'bench', jsonb_build_object('name', (select name from instruments where id = s.benchmark), 'total', bench_total()),
    'players', coalesce((select jsonb_agg(jsonb_build_object('id', x.id, 'name', x.name, 'total', x.total, 'pin', x.pin,
         'planned', x.planned, 'day', x.total / nullif(x.base, 0) - 1) order by x.total desc, x.id)
       from (select pl.id, pl.name, total(pl.id) total, pl.pin_hash is not null pin,
           coalesce((select sum(stake) from orders o where o.player_id = pl.id and o.kind = 'open'), 0) planned,
           (select sn.total from snapshots sn where sn.player_id = pl.id
              and sn.ts <= greatest(date_trunc('day', t(), 'Europe/Berlin'), (select min(ts) from snapshots where player_id = pl.id))
              order by sn.ts desc limit 1) base
         from players pl) x), '[]'),
    'me', portfolio(me(p_token), true))
  from settings s $$;

create or replace function public.bs_market() returns jsonb
language sql stable security definer set search_path = game, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'cat', i.cat, 'sub', i.sub, 'lev', i.max_lev,
    'p', q.price, 'v', q.prev, 'c', q.currency, 'e', q.eur, 't', ep(q.market_time), 'o', is_live(q),
    'd', q.market_time > t() - interval '35 minutes', 'h', q.hold_since is not null, 'a', i.active, 'y', i.yield, 'm', i.pay_months) order by i.sort), '[]')
  from instruments i join quotes q on q.id = i.id where q.eur is not null $$;

create or replace function public.bs_join(p_name text, p_pin text default '', p_code text default '') returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare n text := regexp_replace(trim(coalesce(p_name, '')), '\s+', ' ', 'g'); s settings; pid int;
begin
  select * into s from settings;
  if phase() = 'ende' then return err('Das Spiel ist beendet.'); end if;
  if s.invite_code <> '' and lower(trim(coalesce(p_code, ''))) <> lower(s.invite_code) then return err('Der Einladungscode stimmt nicht.'); end if;
  if char_length(n) not between 2 and 24 or n ~ '[[:cntrl:]<>]' then return err('Der Name braucht 2 bis 24 Zeichen.'); end if;
  if coalesce(p_pin, '') <> '' and p_pin !~ '^\d{4,8}$' then return err('Die PIN besteht aus 4 bis 8 Ziffern.'); end if;
  perform pg_advisory_xact_lock(20270102);
  if (select count(*) from players) >= s.max_players then return err('Es sind schon alle Plätze vergeben.'); end if;
  insert into players(name, name_key, pin_hash, cash, cash_ts, created_at)
    values (n, lower(n), case when coalesce(p_pin, '') = '' then null else hash(lower(n) || ':' || p_pin) end, s.start_cash, t(), t())
    on conflict (name_key) do nothing returning id into pid;
  if pid is null then return err('Den Namen gibt es schon. Bist du das? Dann wähle ihn unten in der Liste aus.'); end if;
  return new_session(pid);
end $$;

create or replace function public.bs_login(p_player int, p_pin text default '') returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pl players;
begin
  select * into pl from players where id = p_player for update;
  if not found then return err('Diesen Spieler gibt es nicht.'); end if;
  if pl.pin_hash is not null then
    if pl.locked_until > now() then return err('Zu viele falsche Versuche. Warte ein paar Minuten.'); end if;
    if pl.pin_hash <> hash(coalesce(pl.pin_salt, pl.name_key) || ':' || coalesce(p_pin, '')) then
      update players set fails = case when fails >= 4 then 0 else fails + 1 end,
        locked_until = case when fails >= 4 then now() + interval '5 minutes' end where id = pl.id;
      return err('Die PIN stimmt nicht.');
    end if;
    update players set fails = 0, locked_until = null where id = pl.id;
  end if;
  return new_session(pl.id);
end $$;

create or replace function public.bs_logout(p_token text) returns jsonb
language sql security definer set search_path = game, pg_temp as $$
  delete from sessions where token_hash = hash(p_token); select '{"ok":true}'::jsonb $$;

create or replace function public.bs_open(p_token text, p_instrument text, p_side int, p_leverage int, p_stake double precision,
  p_sl double precision default null, p_tp double precision default null) returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pid int := me(p_token); s settings; i instruments; q quotes; o orders; c double precision; fee double precision; ph text := phase();
        stake double precision;
begin
  if pid is null then return err('Bitte melde dich neu an.'); end if;
  if ph = 'ende' then return err('Das Spiel ist beendet.'); end if;
  select * into s from settings;
  select * into i from instruments where id = p_instrument and active;
  select * into q from quotes where id = p_instrument;
  if i.id is null or q.eur is null then return err('Dieser Wert ist gerade nicht handelbar.'); end if;
  if p_side is null or p_side not in (-1, 1) then return err('Wähle Long oder Short.'); end if;
  if p_leverage is null or p_leverage not between 1 and i.max_lev then return err('Der Hebel darf höchstens ' || i.max_lev || ' sein.'); end if;
  if p_stake is null or p_stake = 'NaN' or p_stake > 1e12 or p_stake < s.min_stake then return err('Der Einsatz muss mindestens ' || s.min_stake || ' € betragen.'); end if;
  if p_sl is not null and not (p_sl between 0.01 and 0.99) then return err('Die Verlustgrenze muss zwischen 1 und 99 % liegen.'); end if;
  if p_tp is not null and not (p_tp between 0.01 and 100) then return err('Das Gewinnziel muss zwischen 1 und 10.000 % liegen.'); end if;
  perform settle_cash(pid);
  if (select count(*) from orders where player_id = pid) + (select count(*) from positions where player_id = pid) >= 100 then
    return err('Mehr als 100 Positionen sind nicht möglich.'); end if;
  select cash into c from players where id = pid;
  fee := case when ph = 'aufbau' then 0 else s.order_fee end;
  stake := floor(p_stake * 100 + 1e-6) / 100;
  if stake + fee > c + 0.005 then return err('Dafür reicht dein Guthaben nicht.'); end if;
  update players set cash = greatest(0, cash - stake - fee) where id = pid;
  insert into orders(player_id, kind, instrument, side, leverage, stake, fee, sl, tp, free, created_at)
    values (pid, 'open', i.id, p_side, p_leverage, stake, fee, p_sl, p_tp, ph = 'aufbau', t()) returning * into o;
  if ph = 'spiel' and is_live(q) then
    perform fill_open(o, q.eur);
    return jsonb_build_object('status', 'done');
  end if;
  return jsonb_build_object('status', case when ph = 'aufbau' then 'planned' else 'waiting' end);
end $$;

create or replace function public.bs_cancel(p_token text, p_order bigint) returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pid int := me(p_token); o orders;
begin
  if pid is null then return err('Bitte melde dich neu an.'); end if;
  perform settle_cash(pid);
  delete from orders where id = p_order and player_id = pid returning * into o;
  if o.id is null then return err('Diese Order gibt es nicht mehr.'); end if;
  if o.kind = 'open' then update players set cash = cash + o.stake + o.fee where id = pid; end if;
  return '{"status":"cancelled"}';
end $$;

create or replace function public.bs_close(p_token text, p_position bigint, p_fraction double precision default 1) returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pid int := me(p_token); p positions; q quotes; v double precision;
begin
  if pid is null then return err('Bitte melde dich neu an.'); end if;
  if phase() <> 'spiel' then return err('Gerade kann nicht gehandelt werden.'); end if;
  if p_fraction is null or not (p_fraction between 0.01 and 1) then return err('Wähle einen Anteil zwischen 1 und 100 %.'); end if;
  perform 1 from players where id = pid for update;
  select * into p from positions where id = p_position and player_id = pid;
  if not found then return err('Diese Position gibt es nicht mehr.'); end if;
  if exists (select 1 from orders where position_id = p.id) then return err('Für diese Position wartet schon eine Order.'); end if;
  select * into q from quotes where id = p.instrument;
  if is_live(q) then
    v := close_position(p.id, p_fraction, q.eur, 'geschlossen');
    return jsonb_build_object('status', 'done', 'value', v);
  end if;
  insert into orders(player_id, kind, instrument, side, leverage, position_id, fraction, created_at)
    values (pid, 'close', p.instrument, p.side, p.leverage, p.id, p_fraction, t());
  return '{"status":"waiting"}';
end $$;

create or replace function public.bs_protect(p_token text, p_position bigint, p_sl double precision default null,
  p_tp double precision default null) returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pid int := me(p_token);
begin
  if pid is null then return err('Bitte melde dich neu an.'); end if;
  if p_sl is not null and not (p_sl between 0.01 and 0.99) then return err('Die Verlustgrenze muss zwischen 1 und 99 % liegen.'); end if;
  if p_tp is not null and not (p_tp between 0.01 and 100) then return err('Das Gewinnziel muss zwischen 1 und 10.000 % liegen.'); end if;
  update positions set sl = p_sl, tp = p_tp where id = p_position and player_id = pid;
  if not found then return err('Diese Position gibt es nicht mehr.'); end if;
  return '{"status":"done"}';
end $$;

-- Sparplan anlegen (p_id leer) oder ändern
create or replace function public.bs_plan_save(p_token text, p_instrument text, p_amount double precision, p_every text, p_id bigint default null) returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pid int := me(p_token); s settings; a double precision;
begin
  if pid is null then return err('Bitte melde dich neu an.'); end if;
  if phase() = 'ende' then return err('Das Spiel ist beendet.'); end if;
  select * into s from settings;
  if p_amount is null or p_amount = 'NaN' or not (p_amount between 10 and s.start_cash) then return err('Der Betrag muss zwischen 10 € und dem Startguthaben liegen.'); end if;
  if p_every is null or p_every not in ('woche','zweimal','monat') then return err('Wähle, wie oft gekauft werden soll.'); end if;
  a := floor(p_amount * 100 + 1e-6) / 100;
  perform 1 from players where id = pid for update;
  if p_id is not null then
    update plans set amount = a, next_at = case when every = p_every then next_at else next_run(p_every, greatest(t(), s.start_at)) end, every = p_every
      where id = p_id and player_id = pid;
    if not found then return err('Diesen Sparplan gibt es nicht mehr.'); end if;
    return '{"status":"saved"}';
  end if;
  if not exists (select 1 from instruments i join quotes q on q.id = i.id where i.id = p_instrument and i.active) then return err('Dieser Wert ist gerade nicht handelbar.'); end if;
  if (select count(*) from plans where player_id = pid) >= 20 then return err('Mehr als 20 Sparpläne sind nicht möglich.'); end if;
  insert into plans(player_id, instrument, amount, every, next_at, created_at)
    values (pid, p_instrument, a, p_every, next_run(p_every, greatest(t(), s.start_at)), t());
  return '{"status":"created"}';
end $$;

create or replace function public.bs_plan_delete(p_token text, p_id bigint) returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pid int := me(p_token); z double precision;
begin
  if pid is null then return err('Bitte melde dich neu an.'); end if;
  perform settle_cash(pid);
  if not exists (select 1 from plans where id = p_id and player_id = pid) then return err('Diesen Sparplan gibt es nicht mehr.'); end if;
  -- schon angelegte, noch nicht ausgeführte Käufe werden zurückgebucht
  select coalesce(sum(stake + fee), 0) into z from orders where plan_id = p_id;
  update players set cash = cash + z where id = pid;
  delete from plans where id = p_id;
  return '{"status":"deleted"}';
end $$;

create or replace function public.bs_player(p_player int) returns jsonb
language sql stable security definer set search_path = game, pg_temp as $$
  select case when phase() = 'aufbau' then err('Portfolios werden zum Spielstart sichtbar.') else portfolio(p_player, false) end $$;

create or replace function public.bs_activity(p_token text) returns jsonb
language sql stable security definer set search_path = game, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('t', ep(ts), 'kind', kind, 'i', instrument, 'side', side, 'lev', leverage,
     'amount', amount, 'price', price, 'pnl', pnl) order by id desc), '[]')
  from (select * from trades where player_id = me(p_token) order by id desc limit 200) x $$;

-- Verlauf aller Spieler; p_days = 0 heißt ganzes Spiel
create or replace function public.bs_curves(p_days int default 0) returns jsonb
language plpgsql stable security definer set search_path = game, pg_temp as $$
declare s settings; a timestamptz; fine boolean;
begin
  select * into s from settings;
  a := case when p_days > 0 then greatest(s.start_at, t() - make_interval(days => least(p_days, 400))) else s.start_at end;
  fine := least(t(), s.end_at) - a <= interval '14 days';
  return (select coalesce(jsonb_object_agg(player_id, pts), '{}') from (
    select player_id, jsonb_agg(jsonb_build_array(ep(ts), round(total::numeric, 2)) order by ts) pts from (
      select distinct on (player_id, k) player_id, ts, total from (
        select player_id, ts, total, case when fine or ts = first_value(ts) over (partition by player_id order by ts)
          then ts else date_trunc('day', ts, 'Europe/Berlin') end k from snapshots where ts >= a) z
      order by player_id, k, ts desc) y group by player_id) x);
end $$;

create or replace function public.bs_chart(p_instrument text, p_range text default '1y') returns jsonb
language plpgsql security definer set search_path = game, extensions, pg_temp as $$
declare s settings; i instruments; k text; c chart_cache; j jsonb; r record; d jsonb;
begin
  select * into s from settings;
  select * into i from instruments where id = p_instrument;
  select x.* into r from (values ('1d','5m','1d',5,1,'3 minutes'), ('5d','30m','5d',30,7,'15 minutes'), ('1mo','1d','1m',1440,31,'2 hours'),
    ('1y','1d','1y',1440,366,'2 hours')) x(id, eu_iv, eu_range, kr_iv, days, ttl) where x.id = p_range;
  if i.id is null or r.id is null then return '[]'; end if;
  k := i.id || ':' || p_range;
  select * into c from chart_cache where key = k;
  if c.ts > now() - r.ttl::interval then return c.data; end if;
  if i.src = 'kraken' then
    j := http_json(s.kraken_url || '/OHLC?pair=' || i.feed || '&interval=' || r.kr_iv || '&since=' || ep(now() - make_interval(days => r.days)), 2300);
    select jsonb_agg(jsonb_build_array((e.value->>0)::bigint, case when i.invert then 1 / (e.value->>4)::double precision else (e.value->>4)::double precision end) order by e.ordinality)
      into d from jsonb_each(coalesce(j->'result', '{}')) x, jsonb_array_elements(x.value) with ordinality e
      where x.key <> 'last' and (e.value->>4)::double precision > 0;
  elsif s.api_key <> '' then
    j := http_json(s.eu_url || '/candles/?pairs=XETR:' || i.feed || ',TGAT:' || i.feed || '&interval=' || r.eu_iv || '&range=' || r.eu_range || '&fields=c', 2300, null, s.api_key);
    select x.data into d from (
      select jsonb_agg(jsonb_build_array((e.value->>0)::double precision::bigint, (e.value->>1)::double precision) order by e.ordinality) data, count(*) n
      from jsonb_array_elements(coalesce(j->'series', '[]')) with ordinality z, jsonb_array_elements(z.value->'candles') with ordinality e
      where z.value->>'currency' = 'EUR' and e.value->>1 is not null group by z.ordinality) x order by n desc limit 1;
  end if;
  if d is null then return coalesce(c.data, '[]'); end if;
  insert into chart_cache values (k, now(), d) on conflict (key) do update set ts = excluded.ts, data = excluded.data;
  return d;
end $$;

-- ============================================================================
--  Admin-Bereich
-- ============================================================================
-- Passwort setzen oder ändern: select game.admin_passwort('mindestens 10 Zeichen');
create or replace function game.admin_passwort(p text) returns text language plpgsql set search_path = game, pg_temp as $$
declare z text := gen_random_uuid()::text;
begin
  if char_length(coalesce(p, '')) < 10 then raise exception 'Das Passwort braucht mindestens 10 Zeichen.'; end if;
  update admin set salt = z, pw_hash = hash(z || ':' || p), fails = 0, locked_until = null where only_row;
  delete from admin_sessions where true;
  return 'Admin-Passwort gesetzt';
end $$;

create or replace function game.is_admin(p_token text) returns boolean language sql stable as
$$ select exists (select 1 from game.admin_sessions where token_hash = game.hash(p_token) and expires_at > now()) $$;

create or replace function public.bs_admin_login(p_password text) returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare a admin; tok text;
begin
  select * into a from admin for update;
  if a.pw_hash is null then return err('Es ist noch kein Admin-Passwort gesetzt. Führe im SQL Editor aus: select game.admin_passwort(''dein Passwort'');'); end if;
  if a.locked_until > now() then return err('Zu viele falsche Versuche. Warte ein paar Minuten.'); end if;
  if a.pw_hash <> hash(a.salt || ':' || coalesce(p_password, '')) then
    update admin set fails = case when fails >= 9 then 0 else fails + 1 end, locked_until = case when fails >= 9 then now() + interval '5 minutes' end where only_row;
    return err('Das Passwort stimmt nicht.');
  end if;
  update admin set fails = 0, locked_until = null where only_row;
  delete from admin_sessions where expires_at < now();
  tok := replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
  insert into admin_sessions values (hash(tok), now() + interval '7 days');
  return jsonb_build_object('token', tok);
end $$;

create or replace function public.bs_admin_logout(p_token text) returns jsonb
language sql security definer set search_path = game, pg_temp as $$
  delete from admin_sessions where token_hash = hash(p_token); select '{"ok":true}'::jsonb $$;

create or replace function public.bs_admin_state(p_token text) returns jsonb
language plpgsql stable security definer set search_path = game, pg_temp as $$
begin
  if not is_admin(p_token) then return err('Bitte melde dich als Admin an.'); end if;
  return (select jsonb_build_object(
    'settings', jsonb_build_object('invite_code', s.invite_code, 'max_players', s.max_players, 'cash_rate', s.cash_rate, 'fin_rate', s.fin_rate,
      'short_fee', s.short_fee, 'order_fee', s.order_fee, 'spread', s.spread, 'min_stake', s.min_stake),
    'tick', ep(s.last_tick), 'key', s.api_key <> '',
    'quotes', (select count(*) from quotes q join instruments i on i.id = q.id where i.active),
    'missing', (select coalesce(jsonb_agg(name order by sort), '[]') from instruments where active and id not in (select id from quotes)),
    'instruments', (select jsonb_agg(jsonb_build_object('id', i.id, 'name', i.name, 'cat', i.cat, 'feed', i.feed, 'active', i.active, 'lev', i.max_lev,
        'yield', i.yield, 'm', i.pay_months, 'eur', q.eur, 't', ep(q.market_time), 'hold', coalesce(isfinite(q.hold_since), false)) order by i.sort) from instruments i left join quotes q on q.id = i.id),
    'players', (select coalesce(jsonb_agg(portfolio(pl.id, true) || jsonb_build_object('created', ep(pl.created_at), 'locked', coalesce(pl.locked_until > now(), false),
        'logins', (select count(*) from sessions x where x.player_id = pl.id)) order by total(pl.id) desc, pl.id), '[]') from players pl),
    'trades', (select coalesce(jsonb_agg(jsonb_build_object('who', x.name, 't', ep(x.ts), 'kind', x.kind, 'i', x.instrument, 'side', x.side, 'lev', x.leverage,
        'amount', x.amount, 'price', x.price, 'pnl', x.pnl) order by x.id desc), '[]')
      from (select tr.*, pl.name from trades tr join players pl on pl.id = tr.player_id order by tr.id desc limit 100) x),
    'log', (select coalesce(jsonb_agg(jsonb_build_object('t', ep(l.ts), 'msg', l.msg) order by l.id desc), '[]') from (select * from log order by id desc limit 40) l))
  from settings s);
end $$;

create or replace function public.bs_admin_action(p_token text, p_action text, p jsonb default '{}') returns jsonb
language plpgsql security definer set search_path = game, pg_temp as $$
declare pl players; i instruments; a double precision; m text; n text;
begin
  if not is_admin(p_token) then return err('Bitte melde dich als Admin an.'); end if;
  if p_action like 'player_%' then
    select * into pl from players where id = (p->>'id')::int for update;
    if not found then return err('Diesen Spieler gibt es nicht mehr.'); end if;
  elsif p_action like 'instrument_%' then
    select * into i from instruments where id = p->>'id';
    if not found then return err('Diesen Wert gibt es nicht.'); end if;
  end if;
  case p_action
  when 'settings' then
    if exists (select 1 from jsonb_each_text(p) x where x.key in ('cash_rate','fin_rate','short_fee','spread') and not (x.value::double precision between 0 and 0.5)) then
      return err('Zinsen, Gebühr und Spanne müssen zwischen 0 und 50 % liegen.'); end if;
    if (p ? 'order_fee' and not ((p->>'order_fee')::double precision between 0 and 1000)) or (p ? 'min_stake' and not ((p->>'min_stake')::double precision between 1 and 100000))
       or (p ? 'max_players' and not ((p->>'max_players')::int between 1 and 200)) then return err('Ein Wert liegt außerhalb des erlaubten Bereichs.'); end if;
    perform settle_cash(id) from players order by id;     -- bisherige Zinsen noch zum alten Satz
    update settings set invite_code = trim(coalesce(p->>'invite_code', invite_code)), max_players = coalesce((p->>'max_players')::int, max_players),
      cash_rate = coalesce((p->>'cash_rate')::double precision, cash_rate), fin_rate = coalesce((p->>'fin_rate')::double precision, fin_rate),
      short_fee = coalesce((p->>'short_fee')::double precision, short_fee), order_fee = coalesce((p->>'order_fee')::double precision, order_fee),
      spread = coalesce((p->>'spread')::double precision, spread), min_stake = coalesce((p->>'min_stake')::double precision, min_stake) where only_row;
    m := 'Einstellungen geändert';
  when 'player_pin' then
    update players set pin_hash = null, pin_salt = null, fails = 0, locked_until = null where id = pl.id;
    delete from sessions where player_id = pl.id;
    m := 'PIN von ' || pl.name || ' gelöscht';
  when 'player_rename' then
    n := regexp_replace(trim(coalesce(p->>'name', '')), '\s+', ' ', 'g');
    if char_length(n) not between 2 and 24 or n ~ '[[:cntrl:]<>]' then return err('Der Name braucht 2 bis 24 Zeichen.'); end if;
    if exists (select 1 from players where name_key = lower(n) and id <> pl.id) then return err('Den Namen gibt es schon.'); end if;
    update players set name = n, name_key = lower(n), pin_salt = coalesce(pin_salt, pl.name_key) where id = pl.id;
    m := pl.name || ' heißt jetzt ' || n;
  when 'player_cash' then
    a := (p->>'amount')::double precision;
    if a is null or a = 0 or not (abs(a) <= 1e7) then return err('Gib einen Betrag ein.'); end if;
    perform settle_cash(pl.id);
    if (select cash from players where id = pl.id) + a < 0 then return err('So viel freies Guthaben hat der Spieler nicht.'); end if;
    update players set cash = cash + a where id = pl.id;
    insert into trades(player_id, ts, kind, amount) values (pl.id, t(), 'korrektur', a);
    m := 'Guthaben von ' || pl.name || ' geändert um ' || round(a::numeric, 2) || ' Euro';
  when 'player_delete' then
    delete from players where id = pl.id;
    delete from snapshots where player_id = pl.id;
    m := 'Spieler ' || pl.name || ' gelöscht';
  when 'instrument_save' then
    if not ((p->>'yield')::double precision between 0 and 0.5) or not ((p->>'lev')::int between 1 and 100) or p->>'active' is null then return err('Ausschüttung 0 bis 50 %, Hebel 1 bis 100.'); end if;
    update instruments set yield = (p->>'yield')::double precision, max_lev = (p->>'lev')::int, active = (p->>'active')::boolean where id = i.id;
    m := i.name || ' geändert';
  when 'instrument_split' then
    a := (p->>'factor')::double precision;
    if a is null or not (a between 0.001 and 1000) or a = 1 then return err('Gib an, wie viele neue Stück aus einem alten werden, zum Beispiel 2.'); end if;
    m := split(i.id, a);
  when 'instrument_ok' then perform kurs_ok(i.id); m := 'Kurs von ' || i.name || ' bestätigt';
  when 'instrument_dividende' then m := i.name || ': ' || dividende(i.id, (p->>'amount')::double precision);
  when 'password' then
    if char_length(coalesce(p->>'new', '')) < 10 then return err('Das Passwort braucht mindestens 10 Zeichen.'); end if;
    perform admin_passwort(p->>'new'); m := 'Admin-Passwort geändert';
  else return err('Unbekannte Aktion.');
  end case;
  insert into log(msg) values ('Admin: ' || m);
  return jsonb_build_object('ok', true, 'msg', m);
exception when query_canceled then raise;
          when others then return err(sqlerrm);
end $$;

-- ---------------------------------------------------------------- Rechte
do $$ declare f text; begin
  for f in select p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
           where n.nspname = 'public' and p.proname like 'bs\_%' loop
    execute 'revoke all on function ' || f || ' from public';
    execute 'grant execute on function ' || f || ' to anon, authenticated';
  end loop;
end $$;
notify pgrst, 'reload schema';

delete from game.chart_cache where true;

-- ---------------------------------------------------------------- Zeitsteuerung
select cron.schedule('boersenspiel-tick', '* * * * *', 'select game.tick()');
select cron.schedule('boersenspiel-aufraeumen', '17 3 * * *',
  $$delete from cron.job_run_details where end_time < now() - interval '2 days'; delete from game.log where ts < now() - interval '30 days'$$);

-- ---------------------------------------------------------------- Kontrolle
select game.tick() as ergebnis,
  (select count(*) from game.instruments where active) as wertpapiere,
  (select msg from game.log order by id desc limit 1) as letzter_fehler;
