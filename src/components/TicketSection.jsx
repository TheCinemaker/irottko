import React, { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Check, Lock, AlertCircle, ChevronLeft, Minus, Plus, Plane, Armchair, Crown, Users } from 'lucide-react';
import Turnstile from './Turnstile';
import { announcementHeight } from './Navbar';
import { TICKET_PERKS } from '../data/eventData';
import { usePricing, refreshPricing, huf, dayHu, splitOrder } from '../lib/usePricing';
import { normalizeTaxNumber } from '../lib/taxNumber';

/*
  Ticket purchase in four steps, like a flight-booking app:
    1 Jegy   – ticket type and quantity
    2 Nevek  – one attendee name per ticket (named tickets)
    3 Adatok – e-mail, phone, billing
    4 Fizetés – summary, terms, bot check → Barion
  A sticky bar at the bottom (above the tab bar on phones) shows the total
  and the next action. Price and availability are decided on the server.
*/
// One flight (ÍR 0115): step 1 picks the travel class, not a flight.
const STEPS = ['Osztály', 'Utasok', 'Adatok', 'Fizetés'];
// The button says where it leads (like an airline booking flow).
const NEXT = ['Tovább az utasokhoz', 'Tovább az adatokhoz', 'Tovább a fizetéshez'];
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export default function TicketSection() {
  const pricing = usePricing();
  const top = useRef(null);
  const turnstile = useRef(null);

  const [step, setStep] = useState(0);
  // /jegyek?jegy=vip (the VIP page button) opens with the VIP ticket selected
  const [selectedKind, setSelectedKind] = useState(() =>
    new URLSearchParams(window.location.search).get('jegy') === 'vip' ? 'vip' : 'standard'
  );
  const [ticketCount, setTicketCount] = useState(1);
  const [isCompany, setIsCompany] = useState(false);
  const [acceptTerms, setAcceptTerms] = useState(false);
  // newsletter: separate, optional, never pre-ticked (GDPR + Grt. 6. §)
  const [marketingConsent, setMarketingConsent] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [humanToken, setHumanToken] = useState('');

  // Attendees come first; the billing name follows ticket 1 until edited.
  const [names, setNames] = useState(['']);
  const attendees = Array.from({ length: ticketCount }, (_, i) => names[i] || '');
  const setAttendee = (i, value) =>
    setNames((prev) => {
      const next = [...prev];
      next[i] = value;
      return next;
    });

  const [formData, setFormData] = useState({ fullName: '', email: '', phone: '', zip: '', city: '', address: '', companyName: '', taxNumber: '' });
  const [buyerNameEdited, setBuyerNameEdited] = useState(false);
  const buyerName = buyerNameEdited ? formData.fullName : attendees[0];
  const onField = (e) => {
    const { name, value } = e.target;
    if (name === 'fullName') setBuyerNameEdited(true);
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const available = [pricing.standard, pricing.vip].filter(Boolean);
  const selectedTier = available.find((t) => t.kind === selectedKind) || available[0] || null;
  // Price steps by quantity: an order can run over into the next step (mixed price).
  const order = splitOrder(selectedTier ? pricing.chains?.[selectedTier.kind] || [selectedTier] : [], ticketCount);
  const totalPrice = selectedTier ? order.total : 0;
  const mixed = order.parts.length > 1;
  const maxCount = Math.max(1, Math.min(10, order.left));
  const orderText = order.parts.map((p) => `${p.qty} × ${p.tier.name} · ${huf(p.tier.price_huf)}`);

  // ---- step validation ----
  const stepError = (s) => {
    if (s === 0) {
      if (!selectedTier) return 'Válassz osztályt.';
      if (order.short) return `Ennyi szabad hely már nincs: legfeljebb ${maxCount} jegyet választhatsz.`;
      return '';
    }
    if (s === 1) return attendees.some((n) => n.trim().length < 2) ? 'Add meg minden utas nevét.' : '';
    if (s === 2) {
      if (!EMAIL_RE.test(formData.email.trim())) return 'Adj meg egy érvényes e-mail címet – ide küldjük a jegyeket.';
      if (buyerName.trim().length < 2 || !formData.zip.trim() || !formData.city.trim() || !formData.address.trim())
        return 'Töltsd ki a számlázási adatokat.';
      if (isCompany && (!formData.companyName.trim() || !normalizeTaxNumber(formData.taxNumber)))
        return 'Céges vásárlásnál a cégnév és egy érvényes adószám (12345678-1-23) kötelező. Ellenőrizd az adószámot!';
      return '';
    }
    if (s === 3) {
      if (!acceptTerms) return 'A vásárláshoz fogadd el az ÁSZF-et és az adatkezelési tájékoztatót.';
      if (!humanToken) return 'Egy pillanat – ellenőrizzük, hogy nem robot vagy. Próbáld újra pár másodperc múlva.';
    }
    return '';
  };

  const goTo = (s) => {
    setErrorMsg('');
    setStep(s);
    const y = (top.current?.getBoundingClientRect().top || 0) + window.scrollY - 72 - announcementHeight();
    window.scrollTo({ top: Math.max(0, y), behavior: 'smooth' });
  };
  const next = () => {
    const err = stepError(step);
    if (err) return setErrorMsg(err);
    if (step < 3) return goTo(step + 1);
    pay();
  };

  const pay = async () => {
    setSubmitting(true);
    setErrorMsg('');
    try {
      const res = await fetch('/.netlify/functions/barion-start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          kind: selectedTier.kind,
          qty: ticketCount,
          attendeeNames: attendees.map((n) => n.trim()),
          turnstileToken: humanToken === 'no-key' ? '' : humanToken,
          isCompany,
          acceptTerms,
          marketingConsent,
          ...formData,
          fullName: buyerName.trim(),
          expectedTotal: totalPrice, // the server refuses if the price changed meanwhile
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (data.priceChanged) refreshPricing(); // show the new price right away
      if (!res.ok || !data.gatewayUrl) throw new Error(data.error || 'A fizetés indítása nem sikerült. Kérjük, próbáld újra!');
      window.location.assign(data.gatewayUrl);
    } catch (err) {
      console.error('Checkout error:', err);
      setErrorMsg(err.message);
      setSubmitting(false);
      turnstile.current?.reset(); // tokens are single-use
    }
  };

  if (pricing.status !== 'open' || !selectedTier) {
    return (
      <section id="tickets" className="mx-auto max-w-5xl px-5 pb-28">
        <SalesState pricing={pricing} />
      </section>
    );
  }

  return (
    <section id="tickets" ref={top} className="mx-auto max-w-2xl px-5">
      <Progress step={step} onJump={(s) => s < step && goTo(s)} />

      <form
        key={step}
        className="page-in mt-8 min-h-[50vh]"
        onSubmit={(e) => {
          e.preventDefault();
          document.activeElement?.blur();
          next();
        }}
      >
        {/* ---------- 1. Jegy ---------- */}
        {step === 0 && (
          <>
            <StepTitle title="Melyik osztályon utazol?" />
            <div className="grid gap-3">
              {available.map((tier) => {
                const on = tier.kind === selectedTier.kind;
                return (
                  <button
                    key={tier.id}
                    type="button"
                    onClick={() => setSelectedKind(tier.kind)}
                    aria-pressed={on}
                    className={`flex overflow-hidden rounded-[6px] border text-left transition-[border-color,transform] active:scale-[0.99] ${
                      on ? 'border-[#d4af37] bg-[linear-gradient(135deg,rgba(212,175,55,0.14),rgba(212,175,55,0.02)_60%)]' : 'border-white/10 bg-[#0b0812]'
                    }`}
                  >
                   <div className="min-w-0 flex-1 p-5">
                    <div className="flex items-center gap-3">
                      <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] ${on ? 'bg-[#d4af37] text-[#05030a]' : 'border border-[#d4af37]/40 text-[#d4af37]'}`} aria-hidden="true">
                        {tier.kind === 'vip' ? <Crown className="h-5 w-5" strokeWidth={2.25} /> : <Armchair className="h-5 w-5" strokeWidth={2.25} />}
                      </span>
                      <div className="min-w-0">
                        <div className="text-[11px] font-bold uppercase tracking-[0.18em] text-[#d4af37]">
                          {/* airline fare class letters: J = business, Y = economy */}
                          <span className={on ? 'text-white' : 'text-gray-400'}>Class {tier.kind === 'vip' ? 'J' : 'Y'} · </span>
                          {tier.kind === 'vip' ? 'Business · VIP Lounge' : tier.channel === 'door' ? 'Gate-nél váltott jegy' : 'Economy'}
                        </div>
                        <div className="mt-0.5 text-xl font-semibold text-white">{tier.name}</div>
                      </div>
                    </div>
                    {tier.remaining != null && (
                      <div className="mt-2 text-[13px] text-[#d4af37]">
                        Még {tier.remaining} hely ezen az áron
                        {tier.kind === 'standard' && pricing.next && <span className="text-gray-400"> · utána {huf(pricing.next.price_huf)}</span>}
                      </div>
                    )}
                    {on && (
                      <ul className="mt-4 space-y-2 text-[14px] text-gray-300">
                        {TICKET_PERKS[tier.kind].map((perk) => (
                          <li key={perk} className="flex gap-2.5">
                            <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#d4af37]" />
                            {perk}
                          </li>
                        ))}
                      </ul>
                    )}
                   </div>
                   {/* price stub after a perforation – like the hero's boarding-pass button */}
                   <div className={`relative flex w-[6.5rem] shrink-0 flex-col items-center justify-start self-stretch border-l-2 border-dashed px-2 pt-6 text-center ${on ? 'border-[#d4af37]/40 bg-[#d4af37]/10' : 'border-white/10'}`}>
                     {/* notches where the stub tears off */}
                     <span className="absolute -left-[9px] -top-2 h-4 w-4 rounded-full border border-white/10 bg-[#05030a]" aria-hidden="true" />
                     <span className="absolute -bottom-2 -left-[9px] h-4 w-4 rounded-full border border-white/10 bg-[#05030a]" aria-hidden="true" />
                     <div className="text-[17px] font-bold leading-tight tabular-nums text-white">{huf(tier.price_huf)}</div>
                     <div className="text-[11px] text-gray-400">/ fő</div>
                   </div>
                  </button>
                );
              })}
            </div>

            <div className="mt-6 flex items-center justify-between gap-3 rounded-[6px] border border-white/10 bg-[#0b0812] p-4">
              <div className="flex items-center gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[4px] border border-[#d4af37]/40 text-[#d4af37]" aria-hidden="true">
                  <Users className="h-5 w-5" strokeWidth={2.25} />
                </span>
                <div>
                  <div className="text-[15px] font-semibold text-white">Hány utas?</div>
                  <div className="text-[12px] text-gray-500">Egy foglalásban legfeljebb 10</div>
                </div>
              </div>
              <div className="flex items-center gap-4">
                <RoundButton label="Kevesebb jegy" disabled={ticketCount <= 1} onClick={() => setTicketCount(Math.max(1, ticketCount - 1))}>
                  <Minus className="h-4 w-4" />
                </RoundButton>
                <span className="w-6 text-center text-xl font-semibold tabular-nums text-white">{ticketCount}</span>
                <RoundButton label="Több jegy" disabled={ticketCount >= maxCount} onClick={() => setTicketCount(Math.min(maxCount, ticketCount + 1))}>
                  <Plus className="h-4 w-4" />
                </RoundButton>
              </div>
            </div>
            {mixed && (
              <div className="mt-3 flex gap-2.5 rounded-[6px] border border-amber-400/40 bg-amber-400/10 p-4 text-[14px] text-amber-100" role="status">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-amber-300" />
                <div>
                  <strong className="text-white">
                    Az utolsó {order.parts[0].qty} {order.parts[0].tier.name} hely a tiéd {huf(order.parts[0].tier.price_huf)}-ért.
                  </strong>{' '}
                  {order.parts.slice(1).map((p) => `A további ${p.qty} jegy már ${p.tier.name} áron megy (${huf(p.tier.price_huf)}).`).join(' ')}
                </div>
              </div>
            )}
          </>
        )}

        {/* ---------- 2. Nevek ---------- */}
        {step === 1 && (
          <>
            <StepTitle
              title={ticketCount > 1 ? 'Kik utaznak?' : 'Ki utazik?'}
              sub="A beszállókártya névre szóló: ez a név kerül rá, ezt ellenőrzik beszálláskor."
            />
            <div className="grid gap-3">
              {attendees.map((name, i) => (
                <label key={i} className="block">
                  <span className="mb-1.5 block text-[13px] text-gray-400">{i + 1}. utas</span>
                  <input
                    className="field"
                    type="text"
                    value={name}
                    onChange={(e) => setAttendee(i, e.target.value)}
                    placeholder={i === 0 ? 'A te neved' : 'Utas neve'}
                    autoComplete={i === 0 ? 'name' : 'off'}
                    enterKeyHint={i === ticketCount - 1 ? 'next' : 'next'}
                  />
                </label>
              ))}
            </div>
          </>
        )}

        {/* ---------- 3. Adatok ---------- */}
        {step === 2 && (
          <>
            <StepTitle title="Hová küldjük a beszállókártyát?" sub="A beszállókártyákat és a számlát erre az e-mail címre küldjük." />
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="E-mail *" className="sm:col-span-2">
                <input className="field" type="email" name="email" value={formData.email} onChange={onField} autoComplete="email" inputMode="email" />
              </Field>
              <Field label="Telefonszám" className="sm:col-span-2">
                <input className="field" type="tel" name="phone" value={formData.phone} onChange={onField} autoComplete="tel" />
              </Field>
            </div>

            <div className="mt-10 flex items-center justify-between">
              <span className="text-[17px] font-semibold text-white">Számlázás</span>
              <label className="flex cursor-pointer items-center gap-2 text-[13px] text-gray-400">
                <input type="checkbox" checked={isCompany} onChange={(e) => setIsCompany(e.target.checked)} className="accent-[#d4af37]" />
                Cégként vásárolok
              </label>
            </div>
            <div className="mt-4 grid gap-4 sm:grid-cols-3">
              {isCompany ? (
                <>
                  <Field label="Cégnév *" className="sm:col-span-2">
                    <input className="field" type="text" name="companyName" value={formData.companyName} onChange={onField} autoComplete="organization" />
                  </Field>
                  <Field label="Adószám *">
                    <input className="field" type="text" name="taxNumber" value={formData.taxNumber} onChange={onField} placeholder="12345678-2-42" />
                  </Field>
                  <Field label="Kapcsolattartó neve *" className="sm:col-span-3">
                    <input className="field" type="text" name="fullName" value={buyerName} onChange={onField} autoComplete="name" />
                  </Field>
                </>
              ) : (
                <Field label="Számlázási név *" className="sm:col-span-3">
                  <input className="field" type="text" name="fullName" value={buyerName} onChange={onField} autoComplete="name" />
                </Field>
              )}
              <Field label="Irányítószám *">
                <input className="field" type="text" name="zip" value={formData.zip} onChange={onField} autoComplete="postal-code" inputMode="numeric" />
              </Field>
              <Field label="Város *" className="sm:col-span-2">
                <input className="field" type="text" name="city" value={formData.city} onChange={onField} autoComplete="address-level2" />
              </Field>
              <Field label="Utca, házszám *" className="sm:col-span-3">
                <input className="field" type="text" name="address" value={formData.address} onChange={onField} autoComplete="street-address" />
              </Field>
            </div>
          </>
        )}

        {/* ---------- 4. Fizetés ---------- */}
        {step === 3 && (
          <>
            <StepTitle title="Utolsó ellenőrzés." />
            <dl className="divide-y divide-white/[0.08] overflow-hidden rounded-[6px] border border-white/10 bg-[#0b0812] px-5">
              <SummaryRow label="Osztály" onEdit={() => goTo(0)}>
                {orderText.map((t) => (
                  <div key={t}>{t}</div>
                ))}
              </SummaryRow>
              <SummaryRow label={ticketCount > 1 ? 'Utasok' : 'Utas'} onEdit={() => goTo(1)}>
                {attendees.map((n, i) => (
                  <div key={i}>{n}</div>
                ))}
              </SummaryRow>
              <SummaryRow label="E-mail" onEdit={() => goTo(2)}>
                {formData.email}
              </SummaryRow>
              <SummaryRow label="Számla" onEdit={() => goTo(2)}>
                <div>{isCompany ? `${formData.companyName} (${normalizeTaxNumber(formData.taxNumber) || formData.taxNumber})` : buyerName}</div>
                <div className="text-gray-400">
                  {formData.zip} {formData.city}, {formData.address}
                </div>
              </SummaryRow>
            </dl>

            <label className="mt-6 flex cursor-pointer items-start gap-3 text-[14px] leading-snug text-gray-300">
              <input
                type="checkbox"
                checked={acceptTerms}
                onChange={(e) => setAcceptTerms(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 accent-[#d4af37]"
              />
              <span>
                Elfogadom az{' '}
                <a href="/aszf" target="_blank" rel="noreferrer" className="text-[#d4af37] underline">
                  ÁSZF-et
                </a>
                , és megismertem az{' '}
                <a href="/adatkezeles" target="_blank" rel="noreferrer" className="text-[#d4af37] underline">
                  adatkezelési tájékoztatót
                </a>
                . Tudomásul veszem, hogy dátumhoz kötött rendezvényjegy esetén nincs elállási jog.
              </span>
            </label>

            <label className="mt-4 flex cursor-pointer items-start gap-3 text-[14px] leading-snug text-gray-400">
              <input
                type="checkbox"
                checked={marketingConsent}
                onChange={(e) => setMarketingConsent(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 accent-[#d4af37]"
              />
              <span>
                <span className="text-gray-300">Kérek e-mailt a következő Írottkő-bulikról és a Hotel Írottkő ajánlatairól.</span> Nem
                feltétele a vásárlásnak, és bármikor leiratkozhatok (részletek az{' '}
                <a href="/adatkezeles#hirlevel" target="_blank" rel="noreferrer" className="text-[#d4af37] underline">
                  adatkezelési tájékoztatóban
                </a>
                ).
              </span>
            </label>

            <div className="mt-6">
              <Turnstile ref={turnstile} onToken={setHumanToken} />
            </div>
            <p className="mt-4 text-center text-[13px] text-gray-500">
              Az ár tartalmazza az áfát. A fizetésre 7 perced van. A kártyaadatokat a Barion Payment Zrt. kezeli, azokat mi nem látjuk és nem
              tároljuk.
            </p>
          </>
        )}

        {/* Keyboard up (phones): the sticky bar and tab bar hide so the field
            stays visible – this in-form button takes over right under the
            fields. Shown only while typing (html.kb-open, see index.css). */}
        <div className="show-on-keyboard mt-5">
          {errorMsg && (
            <div role="alert" className="mb-3 flex items-start gap-2 text-[13px] text-red-300">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}
          <button type="submit" disabled={submitting} className="btn-primary h-12 w-full text-[15px] disabled:opacity-50">
            {step < 3 ? NEXT[step] : 'Fizetés'}
          </button>
        </div>
      </form>

      {/* ---------- sticky action bar ---------- */}
      <div className="hide-on-keyboard sticky bottom-[var(--tabbar)] z-30 -mx-5 mt-8 border-t border-white/[0.08] bg-[#05030a]/90 px-5 pb-4 pt-3 backdrop-blur-xl">
        {errorMsg && (
          <div role="alert" className="mb-3 flex items-start gap-2.5 rounded-[4px] border border-red-500/40 bg-red-950/50 p-3 text-[13px] text-red-200">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
        <div className="flex items-center gap-3">
          {step > 0 && (
            <button
              type="button"
              onClick={() => goTo(step - 1)}
              aria-label="Vissza"
              className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[4px] border border-white/15 text-white active:scale-95"
            >
              <ChevronLeft className="h-5 w-5" />
            </button>
          )}
          <div className="min-w-0 flex-1">
            <div className="text-[11px] font-semibold uppercase tracking-[0.14em] text-gray-500">
              {mixed ? `${ticketCount} jegy · ${order.parts.map((p) => p.tier.name).join(' + ')}` : `${ticketCount} × ${selectedTier.name}`}
            </div>
            <div className="font-mono text-xl font-bold tabular-nums text-[#f3d77a]">{huf(totalPrice)}</div>
          </div>
          <button type="button" onClick={next} disabled={submitting} className="btn-primary h-12 shrink-0 px-4 text-[14px] disabled:opacity-50">
            {submitting ? (
              <>
                <span className="h-4 w-4 animate-spin rounded-full border-2 border-black border-t-transparent" />
                Fizetés…
              </>
            ) : step < 3 ? (
              NEXT[step]
            ) : (
              <>
                <Lock className="h-4 w-4" />
                Fizetés
              </>
            )}
          </button>
        </div>
        {/* Barion requires its logo next to the pay button */}
        {step === 3 && <BarionNote />}
      </div>
    </section>
  );
}

/* ------------------------------ parts ------------------------------ */

function Progress({ step, onJump }) {
  // A flight route: four stops on a dashed line, the plane sits on the current one.
  return (
    <ol className="relative grid grid-cols-4" aria-label="Vásárlás lépései">
      <span className="absolute left-[12.5%] right-[12.5%] top-[15px] border-t-2 border-dashed border-white/15" aria-hidden="true" />
      <span
        className="absolute left-[12.5%] top-[15px] border-t-2 border-dashed border-[#d4af37] transition-[width] duration-500"
        style={{ width: `${(step / (STEPS.length - 1)) * 75}%` }}
        aria-hidden="true"
      />
      {STEPS.map((label, i) => (
        <li key={label} className="relative">
          <button
            type="button"
            onClick={() => onJump(i)}
            disabled={i >= step}
            aria-current={i === step ? 'step' : undefined}
            className="flex w-full flex-col items-center disabled:cursor-default"
          >
            <span
              className={`flex h-8 w-8 items-center justify-center rounded-full border-2 transition-colors ${
                i === step ? 'border-[#d4af37] bg-[#d4af37] text-[#05030a]' : i < step ? 'border-[#d4af37] bg-[#05030a] text-[#d4af37]' : 'border-white/15 bg-[#05030a] text-gray-600'
              }`}
            >
              {i === step ? <Plane className="h-4 w-4" strokeWidth={2.5} /> : i < step ? <Check className="h-4 w-4" strokeWidth={3} /> : <span className="text-[12px] font-bold">{i + 1}</span>}
            </span>
            <span className={`mt-2 text-[11px] font-bold uppercase tracking-[0.12em] ${i === step ? 'text-white' : i < step ? 'text-[#d4af37]' : 'text-gray-600'}`}>
              {label}
            </span>
          </button>
        </li>
      ))}
    </ol>
  );
}

function StepTitle({ title, sub }) {
  return (
    <div className="mb-6">
      <h2 className="text-[1.75rem] font-semibold leading-tight text-white">{title}</h2>
      {sub && <p className="mt-2 text-[14px] leading-relaxed text-gray-400">{sub}</p>}
    </div>
  );
}

function Field({ label, className = '', children }) {
  return (
    <label className={`block ${className}`}>
      <span className="mb-1.5 block text-[13px] text-gray-400">{label}</span>
      {children}
    </label>
  );
}

function RoundButton({ label, disabled, onClick, children }) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-10 w-10 items-center justify-center rounded-[4px] border border-white/20 text-[#d4af37] transition-transform active:scale-90 disabled:opacity-30"
    >
      {children}
    </button>
  );
}

function SummaryRow({ label, onEdit, children }) {
  return (
    <div className="flex items-start justify-between gap-4 py-4">
      <div className="min-w-0">
        <dt className="text-[12px] font-medium uppercase tracking-[0.15em] text-gray-500">{label}</dt>
        <dd className="mt-1 break-words text-[15px] text-white">{children}</dd>
      </div>
      <button type="button" onClick={onEdit} className="shrink-0 text-[13px] font-medium text-[#d4af37]">
        Módosítás
      </button>
    </div>
  );
}

// Shown instead of the checkout when nothing can be bought right now.
function SalesState({ pricing }) {
  const msg = {
    loading: ['Jegyárak betöltése…', null],
    error: ['A jegyárakat most nem tudjuk betölteni.', 'Kérjük, próbáld újra pár perc múlva.'],
    between: [
      'Az online check-in lezárult.',
      pricing.doorFrom ? `Beszállókártyát a gate-nél válthatsz: ${dayHu(pricing.doorFrom)}, 19:00-tól.` : 'Beszállókártyát a gate-nél válthatsz.',
    ],
    closed: ['A jegyértékesítés jelenleg nem elérhető.', null],
    paused: ['A check-in hamarosan nyílik.', 'A nyitás időpontját itt jelezzük.'],
    landed: ['Ez a járat már leszállt.', 'Köszönjük, hogy velünk repültél!'],
    soon: [
      'A check-in hamarosan nyílik.',
      pricing.opensAt
        ? `Nyitás: ${new Intl.DateTimeFormat('hu-HU', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Budapest' }).format(new Date(pricing.opensAt))}.`
        : null,
    ],
    full: ['Telt ház – a járat megtelt.', 'Minden hely elkelt, jegyet már nem lehet venni – a helyszínen sem.'],
    open: pricing.onlineSoldOut
      ? ['Az online helyek elfogytak.', pricing.doorFrom ? `Beszállókártyát a gate-nél válthatsz: ${dayHu(pricing.doorFrom)}, 19:00-tól.` : null]
      : ['Jegyárak betöltése…', null],
  }[pricing.status] || ['A jegyértékesítés jelenleg nem elérhető.', null];

  return (
    <div className="mx-auto max-w-xl py-16 text-center">
      {pricing.status === 'loading' && (
        <span className="mx-auto mb-6 block h-8 w-8 animate-spin rounded-full border-2 border-[#d4af37] border-t-transparent" />
      )}
      <h2 className="text-3xl font-semibold text-white">{msg[0]}</h2>
      {msg[1] && <p className="mt-4 text-gray-400">{msg[1]}</p>}
      {pricing.status !== 'loading' && (
        <Link to="/" className="link-more mt-8">
          Vissza a főoldalra
        </Link>
      )}
    </div>
  );
}

// Barion requires its logo near the payment button. Official "Barion Smart"
// acceptance banner, unaltered, from design.barion.com → Resources
// (barion.com/resources/banners_cz_sk.zip, dark variant for dark backgrounds).
const BARION_LOGO = '/barion/barion-smart-banner-dark.svg';

function BarionNote() {
  return (
    <div className="mt-3 flex justify-center">
      <img
        src={BARION_LOGO}
        alt="Fizetés Barionnal: Mastercard, Visa, Diners Club, Discover, Apple Pay, Google Pay"
        width="756"
        height="108"
        className="h-auto w-full max-w-[320px]"
      />
    </div>
  );
}
