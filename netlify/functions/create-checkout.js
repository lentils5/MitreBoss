// Mitre BOSS — Stripe Checkout Session creator (zero dependencies).
//
// Creates a secure Stripe-hosted checkout from the cart the browser sends.
// Prices and postage are calculated HERE on the server from a fixed catalogue,
// so a customer can never tamper with what they're charged.
//
// Requires an environment variable in Netlify:  STRIPE_SECRET_KEY = sk_live_...
// (Never put the secret key in the website code — only in Netlify's settings.)

const CATALOG = {
  'ultimate-bundle': { name: 'Ultimate Bundle — Box + Saw + 2-Inch + 4-Inch + 6-Inch + 2 Small Tools + 2 Pencils + Stickers', price: 199.00 },
  'boss-bundle': { name: 'Boss Bundle — Box + Saw + 2-Inch + 2 Small Tools + 2 Pencils + Stickers', price: 159.00 },
  'mitre-boss':  { name: 'Mitre BOSS — The Box',      price: 129.00 },
  'saw':         { name: 'Mitre BOSS Saw (9 TPI)',    price: 13.99 },
  'two-inch':    { name: 'Mitre BOSS 2-Inch Scraper', price: 21.99 },
  'four-inch':   { name: 'Mitre BOSS 4-Inch Stripper', price: 24.99 },
  'six-inch':    { name: 'Mitre BOSS 6-Inch Stripper', price: 26.99 },
  'small-tool':  { name: 'Mitre BOSS Small Tool',     price: 10.00 },
  'koozie':      { name: 'Mitre BOSS Stubby Holder',  price: 20.00 },
  'knife':       { name: 'Mitre BOSS Utility Knife',  price: 18.95 },
};

// Free gift / paid add-on items offered with the bundles.
const GIFTS = { koozie: 'Mitre BOSS Stubby Holder', knife: 'Mitre BOSS Utility Knife' };
function parseGift(g) {
  if (!g || typeof g !== 'object' || !GIFTS[g.type]) return null;
  const saying = typeof g.saying === 'string' ? g.saying.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) : '';
  return { type: g.type, saying };
}
function giftName(g) { return (g.type === 'koozie' && g.saying) ? GIFTS[g.type] + ' — ' + g.saying : GIFTS[g.type]; }

// Mirrors the site's postage rules (one parcel, one rate — everything fits together):
//  - box or bundle present  -> $30 flat (saw + hand tools ride along free)
//  - else saw present       -> $15 flat (hand tools ride along free)
//  - else hand tools only   -> $10 per 4 items (combined)
function flatten(cart) {
  const out = [];
  for (const c of cart) {
    if (c.id === 'byo' && Array.isArray(c.items)) c.items.forEach(it => out.push({ id: it.id, qty: it.qty * c.qty }));
    else out.push({ id: c.id, qty: c.qty });
  }
  return out;
}
function postageFor(cart) {
  const items = flatten(cart);
  if (!items.length) return 0;
  if (items.some(c => c.id === 'mitre-boss' || c.id === 'boss-bundle' || c.id === 'ultimate-bundle')) return 30;
  if (items.some(c => c.id === 'saw')) return 15;
  return Math.ceil(items.reduce((s, c) => s + c.qty, 0) / 4) * 10;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: JSON.stringify({ error: 'Method not allowed' }) };
  }

  const SECRET = process.env.STRIPE_SECRET_KEY;
  if (!SECRET) {
    return { statusCode: 500, body: JSON.stringify({ error: 'Payment is not configured yet.' }) };
  }

  // Parse + sanitise the cart (only known products, sane quantities).
  let cart;
  try {
    const clampQty = (q) => Math.max(1, Math.min(99, parseInt(q, 10) || 1));
    const san = (s) => typeof s === 'string' ? s.replace(/[\r\n]+/g, ' ').trim().slice(0, 80) : '';
    cart = (JSON.parse(event.body || '{}').cart || [])
      .map(c => {
        if (!c) return null;
        if (c.id === 'byo' && Array.isArray(c.items)) {
          const items = c.items.filter(x => x && CATALOG[x.id]).map(x => ({ id: x.id, qty: clampQty(x.qty), saying: san(x.saying) }));
          return items.length ? { id: 'byo', qty: clampQty(c.qty), items } : null;
        }
        if (!CATALOG[c.id]) return null;
        return { id: c.id, qty: clampQty(c.qty), variant: san(c.variant), gift: parseGift(c.gift), addon: parseGift(c.addon) };
      })
      .filter(Boolean);
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Could not read your cart.' }) };
  }
  if (!cart.length) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Your cart is empty.' }) };
  }

  const base = (process.env.URL || 'https://mitreboss.com.au').replace(/\/+$/, '');

  const p = new URLSearchParams();
  p.append('mode', 'payment');
  // Offer card (incl. Apple Pay / Google Pay) and Afterpay. Afterpay is enabled on the
  // account and supports AUD $1–$20,000, so it covers every product and bundle.
  p.append('payment_method_types[0]', 'card');
  p.append('payment_method_types[1]', 'afterpay_clearpay');
  p.append('success_url', base + '/?paid=1');
  p.append('cancel_url', base + '/#buy');
  p.append('billing_address_collection', 'auto');
  p.append('shipping_address_collection[allowed_countries][0]', 'AU');
  p.append('shipping_address_collection[allowed_countries][1]', 'NZ');
  p.append('phone_number_collection[enabled]', 'true');

  // Automatically create a tax invoice for every order and email the PDF to the
  // customer. Your ABN + business name/address come from Stripe business details,
  // so each invoice is a valid Australian tax invoice. (~0.4% per invoice, capped.)
  p.append('invoice_creation[enabled]', 'true');
  p.append('invoice_creation[invoice_data][footer]', 'Total price includes GST (10%). Thank you for supporting an Australian-made business.');

  let i = 0;
  const addLine = (name, price, qty, description) => {
    p.append(`line_items[${i}][price_data][currency]`, 'aud');
    p.append(`line_items[${i}][price_data][product_data][name]`, name);
    if (description) p.append(`line_items[${i}][price_data][product_data][description]`, description);
    p.append(`line_items[${i}][price_data][unit_amount]`, String(Math.round(price * 100)));
    p.append(`line_items[${i}][quantity]`, String(qty));
    i++;
  };
  for (const item of cart) {
    if (item.id === 'byo') {
      let sub = 0, tq = 0; const parts = [];
      for (const it of item.items) { const pr = CATALOG[it.id]; sub += pr.price * it.qty; tq += it.qty; parts.push(it.qty + 'x ' + (it.id === 'koozie' && it.saying ? pr.name + ' (' + it.saying + ')' : pr.name)); }
      const total = tq >= 3 ? Math.round(sub * 90) / 100 : sub;
      addLine('Build Your Own Bundle' + (tq >= 3 ? ' (10% off)' : ''), total, item.qty, parts.join(', '));
      continue;
    }
    const prod = CATALOG[item.id];
    let name = item.variant ? prod.name + ' — ' + item.variant : prod.name;
    // Ultimate Bundle includes one free gift — named on the bundle line.
    if (item.id === 'ultimate-bundle' && item.gift) name += '  [incl. FREE ' + giftName(item.gift) + ']';
    addLine(name, prod.price, item.qty);
    // Paid +$10 add-on gift (both bundles).
    if ((item.id === 'ultimate-bundle' || item.id === 'boss-bundle') && item.addon) {
      addLine(giftName(item.addon) + ' (bundle add-on)', 10, item.qty);
    }
  }

  // Shipping as selectable options: Australia uses the dynamic domestic rule;
  // New Zealand is a flat $41. Customer picks their destination at checkout.
  const auPostage = postageFor(cart);
  p.append('shipping_options[0][shipping_rate_data][type]', 'fixed_amount');
  p.append('shipping_options[0][shipping_rate_data][display_name]', 'Australia');
  p.append('shipping_options[0][shipping_rate_data][fixed_amount][amount]', String(Math.round(auPostage * 100)));
  p.append('shipping_options[0][shipping_rate_data][fixed_amount][currency]', 'aud');
  p.append('shipping_options[1][shipping_rate_data][type]', 'fixed_amount');
  p.append('shipping_options[1][shipping_rate_data][display_name]', 'New Zealand');
  p.append('shipping_options[1][shipping_rate_data][fixed_amount][amount]', '4100');
  p.append('shipping_options[1][shipping_rate_data][fixed_amount][currency]', 'aud');

  try {
    const resp = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + SECRET,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: p.toString(),
    });
    const data = await resp.json();
    if (!resp.ok) {
      return { statusCode: 400, body: JSON.stringify({ error: (data.error && data.error.message) || 'Stripe error' }) };
    }
    return { statusCode: 200, body: JSON.stringify({ url: data.url }) };
  } catch (e) {
    return { statusCode: 502, body: JSON.stringify({ error: 'Could not reach Stripe. Please try again.' }) };
  }
};
