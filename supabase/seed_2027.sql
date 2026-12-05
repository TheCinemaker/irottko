-- =====================================================================
--  ONE NIGHT AT ÍROTTKŐ 2027 – árazás és keretek
--  Futtatás a 020 UTÁN (darabszám szerinti lépcső). Ez az EGYETLEN hely, ahol az árakat állítani kell;
--  az oldal (jegyoldal, nyitókép) innen olvassa őket.
--  Időpontok: magyar idő (+01:00).
--
--  Biztonsági zár: ha már van kifizetett rendelés, nem fut le (ne írjunk át
--  élesben eladott jegytípust). A jövő évi bulinál új slug / új seed kell.
-- =====================================================================

do $$
declare v_event uuid;
begin
  select id into v_event from events where slug = 'one-night-irottko';
  if exists (select 1 from orders where event_id = v_event and status = 'paid') then
    raise exception 'Van már kifizetett rendelés – az árazást ne ezzel a seeddel módosítsd.';
  end if;

  -- teszt-maradékok törlése (csak nem fizetett rendelések)
  delete from tickets where event_id = v_event;
  delete from orders  where event_id = v_event;
  delete from ticket_tiers where event_id = v_event;

  update events
     set online_capacity  = 340,   -- normál online jegyek: 50 + 120 + 170
         capacity         = 390,   -- tűzvédelmi létszám: 340 normál + 25 VIP + 25 helyszíni
         venue_limit      = 390,   -- plafon (013): minden jegy együtt ...
         non_ticket_count = 25,    -- ... mínusz a 25 helyszíni hely, amit a kapunál kézzel intéznek → online max 365
         venue_limit_on   = true,
         max_per_order    = 10,
         sales_open       = false, -- a seed SOSEM nyit: a nyitás az adminban, ha él az éles Barion
         hold_minutes     = 8      -- foglalás 8 perc; a Barion-ablak 7 perc (banki appos jóváhagyás is beleférjen)
   where id = v_event;

  -- A megrendelő árai és keretei (2026-12-05). Az ár DARABSZÁM szerint lép (020):
  -- ha elfogy az Early Bird, jön az Elővétel I., utána az Elővétel II.
  -- Kezdő időpont nincs (NULL): a nyitást az admin „Eladás újraindítása” gombja adja
  -- (events.sales_open). Online eladás kapunyitásig. Helyszíni jegy NINCS a rendszerben:
  -- a 25 helyszíni helyet a kapunál intézik (non_ticket_count fent).
  insert into ticket_tiers (event_id, name, kind, channel, price_huf, quantity, sort_order, sales_from, sales_until, perks) values
  (v_event, 'Early Bird',    'standard', 'online',  6990,  50, 1, null, '2027-01-15 19:00+01', '{}'),
  (v_event, 'Elővétel I.',   'standard', 'online',  7990, 120, 2, null, '2027-01-15 19:00+01', '{}'),
  (v_event, 'Elővétel II.',  'standard', 'online',  8990, 170, 3, null, '2027-01-15 19:00+01', '{}'),
  (v_event, 'VIP',           'vip',      'online', 14990,  25, 1, null, '2027-01-15 19:00+01', '{}');
end $$;
