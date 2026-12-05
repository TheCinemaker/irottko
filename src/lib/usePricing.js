import { useEffect, useState } from 'react';
import { supabase } from './supabaseClient';
import { landingAt } from './schedule.js';

/*
  Live ticket prices from the DB (supabase/seed_2027.sql is the single source).
  Returns { status, standard, vip, next, doorFrom, onlineLeft }:
    status: 'loading' | 'open' | 'between' (online closed, door not yet open)
            | 'soon' (sales not started yet, see opensAt)
            | 'full' (fire-safety limit reached) | 'landed' (the night is over)
            | 'paused' (admin switch events.sales_open = false: "check-in hamarosan nyílik")
            | 'closed' | 'error'
    standard / vip: the tier on sale right now (or null)
    next: the next standard price step after the current one (or null)
*/
const SLUG = import.meta.env.VITE_EVENT_SLUG || 'one-night-irottko';

// Always group thousands ("6 990 Ft"); hu-HU leaves 4-digit numbers ungrouped.
export const huf = (n) => `${String(Math.round(Number(n) || 0)).replace(/\B(?=(\d{3})+(?!\d))/g, '\u00a0')}\u00a0Ft`;

function parse(data) {
  const tiers = data.tiers || [];
  // Price steps by QUANTITY (020_quantity_tiers.sql): a tier is active while it is
  // in its time window and still has places; the first active one is the current price.
  const std = tiers.filter((t) => t.kind === 'standard').sort((a, b) => a.sort_order - b.sort_order || a.price_huf - b.price_huf);
  const stdChain = std.filter((t) => t.active && t.channel === 'online');
  const vipChain = tiers.filter((t) => t.kind === 'vip' && t.active && t.remaining !== 0);
  const standard = std.find((t) => t.active) || null;
  const vip = vipChain[0] || null;
  // Next price step: the next tier in line after the current one.
  const next = standard ? stdChain[stdChain.indexOf(standard) + 1] || null : null;
  const door = std.find((t) => t.channel === 'door');
  const onlineSoldOut = standard?.channel === 'online' && data.online_left === 0;

  // full: the fire-safety limit is reached (013_venue_limit.sql) – nothing can be sold
  const full = data.full === true;
  let status = 'open';
  // the flight has landed (end of the last set): for good, whatever else is set
  if (new Date(data.now) >= landingAt(data.delays)) status = 'landed';
  // sales switched off in the admin (before opening, or an emergency stop):
  // shown as "check-in opens soon", never as "closed" / sold out
  else if (!data.event.sales_open) status = 'paused';
  else if (full) status = 'full';
  else if (!standard && !vip) {
    // before the very first tier starts → 'soon' (with the opening time), not 'online closed'
    const now = new Date(data.now);
    // tiers not over yet (an ended old tier must not count as "sales already started")
    const starts = tiers
      .filter((x) => !x.sales_until || new Date(x.sales_until) > now)
      .map((x) => x.sales_from && new Date(x.sales_from))
      .filter(Boolean)
      .sort((a, b) => a - b);
    if (starts.length && now < starts[0]) status = 'soon';
    else status = door && now < new Date(door.sales_from) ? 'between' : 'closed';
  }

  return {
    status,
    // paused: no price anywhere (the opening date – and so the price step – may still move)
    standard: onlineSoldOut || full || status === 'paused' ? null : standard,
    onlineSoldOut,
    vip: full || status === 'paused' ? null : vip,
    // the current tier and the ones after it – an order can run over into the next step
    chains: { standard: onlineSoldOut || full ? [] : stdChain, vip: full ? [] : vipChain },
    next,
    doorFrom: door?.sales_from || null,
    opensAt: tiers.filter((x) => !x.sales_until || new Date(x.sales_until) > new Date(data.now)).map((x) => x.sales_from).filter(Boolean).sort()[0] || null,
    onlineLeft: data.online_left,
    // passenger announcement from the admin (015_announcement.sql), or null
    announcement: data.announcement || null,
    // delays of the acts, { djId: minutes } (017_board_delays.sql)
    delays: data.delays || {},
  };
}

/*
  One shared, live copy of the public sale state for the whole page (hero,
  ticket section, VIP …). Reloaded
    - when supabase/014_live_sales.sql pings the public "irottko-sales"
      Realtime channel (admin stopped / restarted sales, changed the limit or
      prices) – content-free ping, we re-read get_event_public();
    - every minute as a fallback (full house, price steps, Realtime down);
    - when the tab comes back to the foreground or the network returns.
  A failed reload keeps the last good state (no flicker to "error").
*/
const FALLBACK_MS = 60_000;
let current = { status: 'loading' };
const listeners = new Set();
let started = false;
let loading = false;
let again = false;

async function reload() {
  if (loading) {
    again = true;
    return;
  }
  loading = true;
  try {
    if (!supabase) throw new Error('no client');
    const { data, error } = await supabase.rpc('get_event_public', { p_slug: SLUG });
    if (error || !data?.event) throw error || new Error('no event');
    current = parse(data);
  } catch {
    if (current.status === 'loading') current = { status: 'error' };
  } finally {
    loading = false;
    listeners.forEach((fn) => fn(current));
    if (again) {
      again = false;
      reload();
    }
  }
}

function start() {
  if (started) return;
  started = true;
  reload();
  setInterval(reload, FALLBACK_MS);
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && reload());
  window.addEventListener('online', reload);
  // spread the reloads of many open pages over ~2 s after a ping
  supabase
    ?.channel('irottko-sales')
    .on('broadcast', { event: 'changed' }, () => setTimeout(reload, Math.random() * 2000))
    .subscribe((s) => s === 'SUBSCRIBED' && reload());
}

/** Re-read the sale state now (e.g. after the server reported a price change). */
export const refreshPricing = () => reload();

export function usePricing() {
  const [state, setState] = useState(current);
  useEffect(() => {
    listeners.add(setState);
    start();
    setState(current);
    return () => listeners.delete(setState);
  }, []);
  return state;
}

/**
 * How an order of `qty` tickets splits over the price steps (the server does the
 * same in reserve_tickets): [{ tier, qty }], the total, and the places left in all
 * steps together (Infinity if a step has no limit).
 */
export function splitOrder(chain = [], qty) {
  const parts = [];
  let rest = qty;
  for (const tier of chain) {
    if (rest <= 0) break;
    const take = tier.remaining == null ? rest : Math.min(rest, tier.remaining);
    if (take > 0) parts.push({ tier, qty: take });
    rest -= take;
  }
  const total = parts.reduce((sum, p) => sum + p.qty * p.tier.price_huf, 0);
  const left = chain.some((t) => t.remaining == null) ? Infinity : chain.reduce((sum, t) => sum + (t.remaining || 0), 0);
  return { parts, total, left, short: rest > 0 };
}

/** "december 13." style date for "X-ig" notes. */
export const dayHu = (iso) =>
  new Intl.DateTimeFormat('hu-HU', { month: 'long', day: 'numeric', timeZone: 'Europe/Budapest' }).format(new Date(iso));

/** Button label: "Jegyek 6 990 Ft-tól" while on sale, otherwise just "Jegyek". */
/** Lowest current ticket price (standard or VIP), or null. */
export const fromPrice = (p) => {
  const prices = [p?.standard, p?.vip].filter(Boolean).map((t) => t.price_huf);
  return prices.length ? Math.min(...prices) : null;
};

export const fromLabel = (p) => {
  const prices = [p.standard, p.vip].filter(Boolean).map((t) => t.price_huf);
  return prices.length ? `Beszállókártya ${huf(Math.min(...prices))}-tól` : 'Beszállókártyák';
};
