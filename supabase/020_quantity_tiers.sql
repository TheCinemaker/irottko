-- =====================================================================
--  020 – Darabszám szerinti árlépcső. Többször is futtatható.
--
--  Eddig az ár idő szerint lépett (hetente). Mostantól a KERET szerint:
--  Early Bird (50) → Elővétel I. (120) → Elővétel II. (170), sort_order sorrendben.
--  Egy jegytípus akkor „aktív”, ha az időablakán belül van ÉS van még belőle hely.
--
--  Egy rendelés ÁTLÓGHAT a következő lépcsőbe: ha 3 Early Bird maradt és
--  valaki 5-öt kér, 3 jegy Early Bird áron, 2 Elővétel I. áron megy (vegyes
--  rendelés). A vásárló ezt a fizetés előtt látja (jegyoldal), és ha közben
--  változott, a barion-start az expectedTotal miatt visszadobja (409).
--
--  A nyilvános adat: a jegytípusok maradék darabszáma mindig látszik
--  („Még 12 hely ezen az áron”) – a megrendelő kérése (2026-12-05).
--  A seed_2027.sql-t EZ UTÁN kell futtatni.
-- =====================================================================

-- ---------------------------------------------------------------------
-- Foglalás: a jegyek a lépcsőkön végig, sort_order szerint
-- ---------------------------------------------------------------------
create or replace function public.reserve_tickets(
  p_slug text, p_qty int, p_email text, p_name text,
  p_phone text default null, p_kind text default 'standard'
) returns json
language plpgsql security definer set search_path = pg_catalog, public as $$
declare
  v_event events%rowtype;
  v_tier  record;
  v_order uuid;
  v_total int := 0;
  v_left  int;
  v_take  int;
  v_avail bigint;
  v_lines jsonb := '[]'::jsonb;
  v_first text;
begin
  select * into v_event from events where slug = p_slug for update;   -- esemény szintű zár
  if not found then raise exception 'EVENT_NOT_FOUND'; end if;
  if not v_event.sales_open then raise exception 'SALES_CLOSED'; end if;
  if p_qty < 1 or p_qty > v_event.max_per_order then raise exception 'INVALID_QTY'; end if;

  update orders set status = 'expired'
   where event_id = v_event.id and status = 'pending' and expires_at <= now();

  -- Tűzvédelmi plafon: minden jegyfajta együtt.
  if v_event.venue_limit_on and v_event.venue_limit is not null
     and total_taken(v_event.id) + p_qty > v_event.venue_limit - v_event.non_ticket_count then
    raise exception 'FULL_HOUSE';
  end if;

  -- Van-e egyáltalán aktív lépcső, és elég hely összesen?
  select count(*), sum(case when ts.quantity is null then p_qty else ts.remaining end)
    into v_take, v_avail
    from tier_status ts
   where ts.event_id = v_event.id and ts.kind = p_kind and ts.active
     and (ts.quantity is null or ts.remaining > 0);
  if v_take = 0 then raise exception 'SALES_CLOSED'; end if;
  if coalesce(v_avail, 0) < p_qty then raise exception 'SOLD_OUT'; end if;

  if p_kind = 'standard' and v_event.online_capacity is not null
     and online_taken(v_event.id) + p_qty > v_event.online_capacity then
    raise exception 'SOLD_OUT';
  end if;

  insert into orders(event_id, email, full_name, phone, expires_at)
  values (v_event.id, lower(trim(p_email)), trim(p_name), p_phone,
          now() + make_interval(mins => v_event.hold_minutes))
  returning id into v_order;

  v_left := p_qty;
  for v_tier in
    select ts.id, ts.name, ts.price_huf, ts.quantity, ts.remaining
      from tier_status ts
     where ts.event_id = v_event.id and ts.kind = p_kind and ts.active
       and (ts.quantity is null or ts.remaining > 0)
     order by ts.sort_order
  loop
    exit when v_left = 0;
    v_take := case when v_tier.quantity is null then v_left else least(v_left, v_tier.remaining) end;
    insert into tickets(order_id, event_id, tier_id, price_huf, holder_name)
    select v_order, v_event.id, v_tier.id, v_tier.price_huf, trim(p_name)
    from generate_series(1, v_take);
    v_total := v_total + v_take * v_tier.price_huf;
    v_lines := v_lines || jsonb_build_object('tier', v_tier.name, 'qty', v_take, 'price_huf', v_tier.price_huf);
    v_first := coalesce(v_first, v_tier.name);
    v_left  := v_left - v_take;
  end loop;

  if v_left > 0 then raise exception 'SOLD_OUT'; end if;   -- nem fordulhat elő (fent ellenőrizve), de biztos, ami biztos

  update orders set total_huf = v_total where id = v_order;
  return json_build_object('order_id', v_order, 'total_huf', v_total, 'tier', v_first, 'lines', v_lines,
                           'expires_at', now() + make_interval(mins => v_event.hold_minutes));
end $$;

revoke execute on function public.reserve_tickets(text, int, text, text, text, text) from public, anon, authenticated;
grant  execute on function public.reserve_tickets(text, int, text, text, text, text) to service_role;

-- ---------------------------------------------------------------------
-- Publikus adat: ugyanaz, mint a 017-ben, de
--   'active'    = időablakban VAN és van még hely (az elfogyott lépcső nem aktív),
--   'remaining' = mindig látszik, ha van keret.
-- ---------------------------------------------------------------------
create or replace function public.get_event_public(p_slug text)
returns json language sql stable security definer set search_path = pg_catalog, public as $$
  with e as (select * from events where slug = p_slug)
  select json_build_object(
    'event', (select json_build_object('slug', slug, 'title', title, 'sales_open', sales_open,
                                       'online_capacity', online_capacity) from e),
    'now', now(),
    'announcement', (select nullif(trim(e.announcement), '') from e),
    'delays', (select e.board_delays from e),
    'full', (select e.venue_limit_on and e.venue_limit is not null
                    and total_taken(e.id) >= e.venue_limit - e.non_ticket_count from e),
    'online_left', (select case when e.online_capacity is null then null
                                when e.online_capacity - online_taken(e.id) <= 0 then 0
                                else null end from e),
    'tiers', coalesce((select json_agg(json_build_object(
                'id', ts.id, 'name', ts.name, 'kind', ts.kind, 'channel', ts.channel,
                'price_huf', ts.price_huf, 'sales_from', ts.sales_from, 'sales_until', ts.sales_until,
                'sort_order', ts.sort_order,
                'active', ts.active and (ts.quantity is null or ts.remaining > 0),
                'remaining', ts.remaining,
                'perks', ts.perks)
              order by ts.kind, ts.sort_order)
              from tier_status ts join e on e.id = ts.event_id), '[]'::json)
  );
$$;

revoke execute on function public.get_event_public(text) from public;
grant  execute on function public.get_event_public(text) to anon, authenticated, service_role;

-- Ellenőrzés: a lépcsők és a maradék helyek
select t->>'name' as nev, t->>'price_huf' as ar, t->>'remaining' as maradt, t->>'active' as aktiv
  from json_array_elements((public.get_event_public('one-night-irottko'))->'tiers') t;
