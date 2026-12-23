// Receiving Tracker backend logic.
// Reads the inventory system's wh.* tables only; every write goes to trk.*.
//
// db interface: db.transaction(async (tx) => ...), tx.query(sql, params) resolves to rows[].
// Call: handle(db, fn, args, { code, user, client, signedIn, shopify })
//   code     = shared staff password (header x-trk-code)
//   user     = name of the person acting (header x-trk-user)
//   client   = caller's IP address (used to lock out repeated wrong passwords)
//   signedIn = the call carries a signed-in inventory system user's token (verified by the gateway)
//   shopify  = Shopify client from shopify.js, or null when Shopify is not configured

export const STEPS = ['2', '3', '4a', '4b', '5'];
export const STEP_LABELS = {
  '1': 'Imported',
  '2': 'Qty Confirmed',
  '3': 'Inventory Confirmed',
  '4a': 'Listed Online',
  '4b': 'Renfrew Count',
  '5': 'On Store Shelf'
};
const STEP_COL = { '2': 's2', '3': 's3', '4a': 's4a', '4b': 's4b', '5': 's5' };
// Only these steps (and their undo) need a password
const STEP_PASSWORD = { '3': ['pw_step3', 'Manager 1 (Inventory Confirmed)'], '4a': ['pw_step4a', 'Manager 2 (Listed Online)'] };
const SYSTEM_USER = 'System';
const PENDING = 'PENDING';
const PASSWORD_KEYS = ['pw_access', 'pw_step3', 'pw_step4a', 'pw_admin'];
const MIN_PASSWORD_LENGTH = 8;
// Wrong passwords: 5 per IP or 50 in total per password within 15 minutes locks that password for the rest of the window
const LOCKOUT = { perClient: 5, total: 50, minutes: 15 };
// The inventory system's Qty Confirmed button works without the staff password (its users are already signed in)
const SIGNED_IN_ACTIONS = ['getStatus', 'completeStep:2'];
const REMOVE_REASONS = { TO_STORE: 'To store floor', SOLD: 'Sold', DAMAGED: 'Damaged', ADJUST: 'Qty adjustment', OTHER: 'Other' };

export class UserError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'UserError';
    this.code = code || '';
  }
}

const accessCache = new Map();

export async function handle(db, fn, args, ctx) {
  const api = API[fn];
  const shopifyAction = SHOPIFY_ACTIONS[fn];
  if (!api && !shopifyAction) throw new UserError('Unknown action: ' + fn);
  const payload = (args && typeof args === 'object') ? args : {};
  const action = fn === 'completeStep' ? fn + ':' + String(payload.step || '') : fn;
  const context = {
    code: String((ctx && ctx.code) || ''),
    user: cleanText((ctx && ctx.user) || '', 40),
    client: cleanText((ctx && ctx.client) || '', 64),
    skipAccess: !!(ctx && ctx.signedIn) && SIGNED_IN_ACTIONS.includes(action),
    shopify: (ctx && ctx.shopify) || null
  };
  // Work that must run after the transaction commits (Shopify calls); each job returns the new result
  const after = [];
  context.after = (job) => after.push(job);
  try {
    if (shopifyAction) return await shopifyAction(db, payload, context);
    let result = await db.transaction(async (tx) => {
      await checkAccess(tx, context);
      return api(tx, payload, context);
    });
    for (const job of after) result = await job(db, result);
    return result;
  } catch (error) {
    if (error && error.authKey) await recordFailure(db, context.client, error.authKey);
    throw error;
  }
}

// ---------- helpers ----------

function cleanText(value, max) {
  return String(value == null ? '' : value).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max || 200);
}

function cleanUpc(value) {
  return String(value == null ? '' : value).replace(/\s+/g, '').slice(0, 40);
}

const sameUpc = (a, b) => String(a || '').replace(/^0+/, '') === String(b || '').replace(/^0+/, '');

function wholeNumber(value, label, { min = 0 } = {}) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new UserError(`${label} must be a whole number of at least ${min}.`);
  return n;
}

function requireUser(ctx) {
  if (!ctx.user) throw new UserError('Please enter your name first.', 'NEED_USER');
  return ctx.user;
}

async function setting(tx, key) {
  const rows = await tx.query('select value from trk.settings where key = $1', [key]);
  return rows.length ? rows[0].value : null;
}

async function checkAccess(tx, ctx) {
  if (ctx.skipAccess) return;
  const code = ctx.code;
  const hash = await setting(tx, 'pw_access');
  if (!hash) return;
  if (!code) throw new UserError('Please enter the staff password.', 'ACCESS');
  const cacheKey = hash + '|' + code;
  const cached = accessCache.get(cacheKey);
  if (cached && cached > Date.now()) return;
  await assertNotLocked(tx, ctx.client, 'pw_access');
  const rows = await tx.query('select extensions.crypt($1::text, $2::text) = $2::text as ok', [code, hash]);
  if (!rows[0].ok) throw wrongPassword('Incorrect staff password.', 'ACCESS', 'pw_access');
  if (accessCache.size > 200) accessCache.clear();
  accessCache.set(cacheKey, Date.now() + 5 * 60 * 1000);
}

// Passes if the password matches any of the keys
async function verifyPassword(tx, ctx, keys, password, label) {
  const rows = await tx.query(
    `select key, extensions.crypt($1::text, value) = value as ok from trk.settings
     where key = any(array(select json_array_elements_text($2::text::json)))`,
    [String(password || ''), JSON.stringify(keys)]
  );
  if (!rows.length) throw new UserError(`The ${label} password has not been set yet. Ask an admin to set it.`);
  if (!password) throw new UserError(`Please enter the ${label} password.`, 'PASSWORD');
  const lockKey = keys.join('|');
  await assertNotLocked(tx, ctx.client, lockKey);
  if (!rows.some((r) => r.ok)) throw wrongPassword(`Incorrect ${label} password.`, 'PASSWORD', lockKey);
}

function wrongPassword(message, code, key) {
  return Object.assign(new UserError(message, code), { authKey: key });
}

async function assertNotLocked(tx, client, key) {
  const rows = await tx.query(
    `select count(*) filter (where client = $1) as mine, count(*) as total from trk.auth_failures
     where key = $2 and at > now() - make_interval(mins => $3::int)`,
    [client || '', key, LOCKOUT.minutes]
  );
  if (Number(rows[0].mine) >= LOCKOUT.perClient || Number(rows[0].total) >= LOCKOUT.total) {
    throw new UserError(`Too many wrong passwords. Please wait ${LOCKOUT.minutes} minutes and try again.`, 'LOCKED');
  }
}

// Runs in its own transaction: the failed request's transaction is rolled back
async function recordFailure(db, client, key) {
  try {
    await db.transaction(async (tx) => {
      await tx.query('insert into trk.auth_failures (client, key) values ($1, $2)', [client || '', key]);
      await tx.query("delete from trk.auth_failures where at < now() - interval '1 day'");
    });
  } catch (e) {
    console.error('recordFailure', e);
  }
}

async function adminKeys(tx) {
  return (await setting(tx, 'pw_admin')) ? ['pw_admin'] : ['pw_step3', 'pw_step4a'];
}

async function whExists(tx) {
  const rows = await tx.query("select to_regclass('wh.shipments') is not null as ok");
  return rows[0].ok;
}

// Start tracking shipments created in the inventory system after go_live
async function syncShipments(tx) {
  if (!(await whExists(tx))) return;
  await tx.query(
    `insert into trk.shipments (shipment_id, supplier, name, created_at)
     select s.shipment_id, s.supplier, s.name, s.created_at from wh.shipments s
     where s.shipment_id is not null
       and s.created_at >= coalesce((select value::timestamptz from trk.settings where key = 'go_live'), now())
     on conflict (shipment_id) do nothing`
  );
  await dropDeletedShipments(tx);
}

// A shipment deleted in the inventory system before any work started (e.g. the supplier changed it and
// it will be imported again) simply disappears here, so a re-import under the same name starts clean.
// Shipments that already have a completed step, counted or stored Renfrew units, or a Shopify transfer
// stay on the list, marked "Deleted in inventory". Archived inventory shipments are not deleted ones.
async function dropDeletedShipments(tx) {
  const archive = (await tx.query("select to_regclass('wh.shipments_archive') is not null as ok"))[0].ok;
  const gone = await tx.query(
    `delete from trk.shipments t
     where not t.ignored
       and t.s2_at is null and t.s3_at is null and t.s4a_at is null and t.s4b_at is null and t.s5_at is null
       and not exists (select 1 from wh.shipments s where s.shipment_id = t.shipment_id)
       ${archive ? 'and not exists (select 1 from wh.shipments_archive a where a.shipment_id = t.shipment_id)' : ''}
       and not exists (select 1 from trk.renfrew_checks c where c.shipment_id = t.shipment_id and (c.counted_qty > 0 or c.put_qty > 0))
       and not exists (select 1 from trk.renfrew_stock st where st.shipment_id = t.shipment_id)
       and not exists (select 1 from trk.shopify_transfers x where x.shipment_id = t.shipment_id)
     returning t.shipment_id`
  );
  if (gone.length) {
    await tx.query('delete from trk.renfrew_checks where shipment_id = any($1::text[])', [gone.map((r) => r.shipment_id)]);
  }
}

// Track a shipment on demand (e.g. Qty Confirmed pressed in the inventory system for an older shipment)
async function ensureShipment(tx, shipmentId) {
  const rows = await tx.query('select ignored from trk.shipments where shipment_id = $1', [shipmentId]);
  if (rows.length) return { ignored: !!rows[0].ignored };
  if (!(await whExists(tx))) return null;
  const added = await tx.query(
    `insert into trk.shipments (shipment_id, supplier, name, created_at)
     select shipment_id, supplier, name, created_at from wh.shipments where shipment_id = $1
     on conflict (shipment_id) do nothing returning shipment_id`,
    [shipmentId]
  );
  return added.length ? { ignored: false } : null;
}

// Renfrew units per shipment = the larger of plan and actual RENFREW allocation, line by line
function shipmentColumns(wh) {
  const renfrewUnits = wh
    ? `(select coalesce(sum(greatest(coalesce(l.required_renfrew_qty, 0), coalesce(ra.q, 0))), 0)
        from wh.shipment_lines l
        left join lateral (select sum(a.qty) as q from wh.allocations a where a.shipment_line_id = l.line_id and a.type = 'RENFREW') ra on true
        where l.shipment_id = t.shipment_id)`
    : '0';
  return `
  t.shipment_id, coalesce(s.supplier, t.supplier) as supplier, coalesce(s.name, t.name) as name,
  coalesce(s.created_at, t.created_at) as created_at, s.status as wh_status, s.finalized_at as wh_finalized_at,
  (s.shipment_id is null) as wh_missing,
  t.s2_at, t.s2_by, t.s3_at, t.s3_by, t.s4a_at, t.s4a_by, t.s4b_at, t.s4b_by, t.s4b_note, t.s5_at, t.s5_by, t.s5_note,
  ${renfrewUnits} as renfrew_units,
  (select coalesce(sum(c.counted_qty), 0) from trk.renfrew_checks c where c.shipment_id = t.shipment_id) as counted_units,
  (select coalesce(sum(c.counted_qty - c.put_qty), 0) from trk.renfrew_checks c where c.shipment_id = t.shipment_id) as unput_units,
  (select coalesce(sum(st.qty), 0) from trk.renfrew_stock st where st.shipment_id = t.shipment_id and st.location_code = 'PENDING') as pending_units`;
}

// Some inventory shipments have no name; fall back to the part of shipment_id after '|'
function displayName(name, shipmentId) {
  if (name) return name;
  const id = String(shipmentId || '');
  return id.includes('|') ? id.slice(id.indexOf('|') + 1) : id;
}

function shipmentOut(row) {
  const steps = { '1': { at: row.created_at, by: '' } };
  for (const step of STEPS) {
    const col = STEP_COL[step];
    steps[step] = row[col + '_at'] ? { at: row[col + '_at'], by: row[col + '_by'] || '' } : null;
  }
  const renfrewUnits = Number(row.renfrew_units || 0);
  // Nothing goes to Renfrew: 4b and 5 are not needed
  const renfrewNA = renfrewUnits === 0 && !row.s4b_at;
  const pendingUnits = Number(row.pending_units || 0);
  // Items arrive at Renfrew at different times: after 4a, what has been counted can go onto the store
  // floor before 4b is complete (step 5 itself is completed after 4b)
  const partialShelf = !!steps['4a'] && !steps['4b'] && !steps['5'] && !renfrewNA;
  return {
    shipmentId: row.shipment_id,
    supplier: row.supplier || '',
    name: displayName(row.name, row.shipment_id),
    createdAt: row.created_at,
    whStatus: row.wh_status || (row.wh_missing ? 'MISSING' : ''),
    whFinalizedAt: row.wh_finalized_at || null,
    steps,
    s4bNote: row.s4b_note || '',
    s5Note: row.s5_note || '',
    renfrewUnits,
    countedUnits: Number(row.counted_units || 0),
    // Counted in 4b but not put away yet
    unputUnits: Number(row.unput_units || 0),
    // This shipment's units in Pending (waiting to go onto the store floor)
    pendingUnits,
    renfrewNA,
    partialShelf,
    shelveNow: partialShelf && pendingUnits > 0,
    nextSteps: nextSteps(steps, renfrewNA),
    done: !!row.s5_at
  };
}

// Flow: 1 -> 2 -> two parallel lanes [3 -> 4a] and [4b] -> 5
export const PREREQ = { '2': [], '3': ['2'], '4a': ['3'], '4b': ['2'], '5': ['4a', '4b'] };
const LATER = { '2': ['3', '4b'], '3': ['4a'], '4a': ['5'], '4b': ['5'], '5': [] };

export function nextSteps(steps, renfrewNA = false) {
  const has = (k) => !!steps[k] || (renfrewNA && (k === '4b' || k === '5'));
  return STEPS.filter((k) => !has(k) && PREREQ[k].every(has));
}

function whJoin(wh) {
  return wh
    ? 'left join wh.shipments s on s.shipment_id = t.shipment_id'
    : 'left join (select null::text as shipment_id, null::text as supplier, null::text as name, null::timestamptz as created_at, null::text as status, null::timestamptz as finalized_at) s on false';
}

async function loadShipmentRow(tx, shipmentId) {
  const wh = await whExists(tx);
  const rows = await tx.query(
    `select ${shipmentColumns(wh)} from trk.shipments t
     ${whJoin(wh)} where t.shipment_id = $1`,
    [shipmentId]
  );
  if (!rows.length) throw new UserError('Shipment not found: ' + shipmentId);
  return rows[0];
}

// Shipment lines with PO / MARINE / RENFREW allocations
async function loadLines(tx, shipmentId) {
  if (!(await whExists(tx))) return [];
  const query = (lineTable, allocTable) => tx.query(
    `select l.line_id, p.product_name, p.upc, coalesce(l.expected_qty, 0) as expected_qty,
            coalesce(l.received_qty, 0) as received_qty, coalesce(l.required_po_qty, 0) as required_po_qty,
            coalesce(l.required_renfrew_qty, 0) as required_renfrew_qty, l.status,
            coalesce(a.po_qty, 0) as po_alloc, coalesce(a.marine_qty, 0) as marine_alloc,
            coalesce(a.renfrew_qty, 0) as renfrew_alloc, coalesce(a.ng_qty, 0) as ng_alloc, a.orders
     from ${lineTable} l
     left join wh.products p on p.product_id = l.product_id
     left join lateral (
       select sum(x.qty) filter (where x.type = 'PO'
                                  or (x.type = 'OUTBOUND' and x.location_code = 'PICKED' and coalesce(x.reference_id, '') <> '')) as po_qty,
              sum(x.qty) filter (where x.type = 'MARINE') as marine_qty,
              sum(x.qty) filter (where x.type = 'RENFREW') as renfrew_qty,
              sum(x.qty) filter (where x.type = 'NG') as ng_qty,
              string_agg(distinct nullif(x.order_number, ''), ', ') filter (where x.type = 'PO' and x.qty > 0) as orders
       from ${allocTable} x where x.shipment_line_id = l.line_id
     ) a on true
     where l.shipment_id = $1
     order by l._rid`,
    [shipmentId]
  );
  let rows = await query('wh.shipment_lines', 'wh.allocations');
  if (!rows.length) rows = await query('wh.shipment_lines_archive', 'wh.allocations_archive');
  return rows.map((r) => {
    const expected = Number(r.expected_qty);
    const po = Number(r.required_po_qty);
    const renfrew = Number(r.required_renfrew_qty);
    const renfrewAlloc = Number(r.renfrew_alloc);
    return {
      lineId: r.line_id,
      productName: r.product_name || '',
      upc: r.upc || '',
      expectedQty: expected,
      receivedQty: Number(r.received_qty),
      status: r.status || '',
      po: { plan: po, allocated: Number(r.po_alloc), orders: r.orders || '' },
      marine: { plan: Math.max(0, expected - po - renfrew), allocated: Number(r.marine_alloc) },
      renfrew: { plan: renfrew, allocated: renfrewAlloc },
      ngQty: Number(r.ng_alloc),
      // Renfrew expected qty: the larger of plan and actual allocation
      renfrewQty: Math.max(renfrew, renfrewAlloc)
    };
  });
}

// While 4b is open, the Renfrew count list follows the inventory system (new lines added, expected qty updated).
// Once 4b is complete the list is frozen; differences are shown instead (inventoryQty on each check).
async function syncChecks(tx, shipmentId, lines) {
  const renfrewLines = lines.filter((l) => l.renfrewQty > 0);
  for (const line of renfrewLines) {
    await tx.query(
      `insert into trk.renfrew_checks (shipment_id, line_id, upc, product_name, expected_qty, counted_qty)
       values ($1, $2, $3, $4, $5::int, 0)
       on conflict (shipment_id, line_id) do update
       set expected_qty = excluded.expected_qty, upc = excluded.upc, product_name = excluded.product_name`,
      [shipmentId, line.lineId, line.upc, line.productName, line.renfrewQty]
    );
  }
  const keep = renfrewLines.map((l) => l.lineId);
  // Lines no longer going to Renfrew: drop if untouched, otherwise expect 0
  await tx.query(
    `delete from trk.renfrew_checks where shipment_id = $1 and counted_qty = 0 and put_qty = 0
       and line_id <> all(array(select json_array_elements_text($2::text::json)))`,
    [shipmentId, JSON.stringify(keep)]
  );
  await tx.query(
    `update trk.renfrew_checks set expected_qty = 0 where shipment_id = $1
       and line_id <> all(array(select json_array_elements_text($2::text::json)))`,
    [shipmentId, JSON.stringify(keep)]
  );
}

async function loadChecks(tx, shipmentId) {
  return tx.query('select * from trk.renfrew_checks where shipment_id = $1 order by product_name, line_id', [shipmentId]);
}

async function logEvent(tx, shipmentId, step, action, user, note) {
  await tx.query(
    'insert into trk.events (shipment_id, step, action, by_name, note) values ($1, $2, $3, $4, $5)',
    [shipmentId, step, action, user, note || null]
  );
}

async function setStep(tx, shipmentId, step, user) {
  const col = STEP_COL[step];
  await tx.query(`update trk.shipments set ${col}_at = now(), ${col}_by = $2 where shipment_id = $1`, [shipmentId, user]);
}

async function clearStep(tx, shipmentId, step) {
  const col = STEP_COL[step];
  await tx.query(`update trk.shipments set ${col}_at = null, ${col}_by = null where shipment_id = $1`, [shipmentId]);
}

async function logMove(tx, m) {
  await tx.query(
    `insert into trk.renfrew_moves (upc, product_name, shipment_id, from_code, to_code, qty, reason, by_name)
     values ($1, $2, $3, $4, $5, $6::int, $7, $8)`,
    [m.upc, m.productName || '', m.shipmentId || '', m.from || null, m.to || null, m.qty, m.reason, m.user]
  );
}

async function addStock(tx, { locationCode, upc, productName, shipmentId, qty }) {
  await tx.query(
    `insert into trk.renfrew_stock (location_code, upc, product_name, shipment_id, qty)
     values ($1, $2, $3, $4, $5::int)
     on conflict (location_code, upc, shipment_id)
     do update set qty = trk.renfrew_stock.qty + excluded.qty,
                   product_name = coalesce(nullif(excluded.product_name, ''), trk.renfrew_stock.product_name),
                   updated_at = now()`,
    [locationCode, upc, productName || '', shipmentId || '', qty]
  );
}

// Take qty of a UPC from a location, oldest stock first; returns the portions taken (one per source shipment)
async function takeFromLocation(tx, locationCode, upc, qty, preferredShipmentId = '') {
  const rows = await tx.query(
    `select * from trk.renfrew_stock where location_code = $1 and ltrim(upc, '0') = ltrim($2, '0')
     order by ($3 <> '' and shipment_id = $3) desc, id for update`,
    [locationCode, upc, preferredShipmentId]
  );
  const available = rows.reduce((n, r) => n + Number(r.qty), 0);
  if (!available) throw new UserError(`${locationCode} has none of this item (${upc}).`, 'NOT_FOUND');
  if (available < qty) throw new UserError(`Not enough stock: ${locationCode} only has ${available}.`);
  const portions = [];
  let left = qty;
  for (const r of rows) {
    if (!left) break;
    const n = Math.min(left, Number(r.qty));
    if (n === Number(r.qty)) await tx.query('delete from trk.renfrew_stock where id = $1::bigint', [r.id]);
    else await tx.query('update trk.renfrew_stock set qty = qty - $2::int, updated_at = now() where id = $1::bigint', [r.id, n]);
    portions.push({ row: r, qty: n });
    left -= n;
  }
  return { portions, available };
}

// Default put-away box: the first active box of the Main Rack ('' if there is none)
async function defaultBox(tx) {
  const rows = await tx.query(
    `select code from trk.renfrew_locations where rack = 'MAIN' and active
     order by coalesce(substring(code from '-(\\d+)$')::int, 0), code limit 1`
  );
  return rows.length ? rows[0].code : '';
}

async function requireLocation(tx, code) {
  const rows = await tx.query('select * from trk.renfrew_locations where code = $1 and active', [cleanText(code, 20).toUpperCase()]);
  if (!rows.length) throw new UserError('Location not found: ' + code);
  return rows[0];
}

async function shipmentLabels(tx, ids) {
  const list = [...new Set(ids.filter(Boolean))];
  if (!list.length) return {};
  const wh = await whExists(tx);
  const rows = await tx.query(
    `select t.shipment_id, coalesce(s.supplier, t.supplier) as supplier, coalesce(s.name, t.name) as name,
            t.s4a_at, t.s5_at
     from trk.shipments t ${whJoin(wh)} where t.shipment_id = any(array(select json_array_elements_text($1::text::json)))`,
    [JSON.stringify(list)]
  );
  const out = {};
  for (const r of rows) out[r.shipment_id] = { supplier: r.supplier || '', name: displayName(r.name, r.shipment_id), step4a: !!r.s4a_at, done: !!r.s5_at };
  return out;
}

function stockOut(row, labels) {
  return {
    id: String(row.id),
    locationCode: row.location_code,
    upc: row.upc,
    productName: row.product_name || '',
    shipmentId: row.shipment_id || '',
    shipment: labels[row.shipment_id] || null,
    qty: Number(row.qty),
    updatedAt: row.updated_at
  };
}

// One entry per location + UPC; the source shipments are listed underneath
function mergeStock(rows, labels) {
  const out = [];
  const index = {};
  for (const r of rows) {
    const key = r.location_code + '|' + String(r.upc).replace(/^0+/, '');
    let item = index[key];
    if (!item) {
      item = index[key] = { locationCode: r.location_code, upc: r.upc, productName: r.product_name || '', qty: 0, sources: [], updatedAt: r.updated_at };
      out.push(item);
    }
    item.qty += Number(r.qty);
    if (!item.productName && r.product_name) item.productName = r.product_name;
    if (r.updated_at > item.updatedAt) item.updatedAt = r.updated_at;
    item.sources.push({ shipmentId: r.shipment_id || '', shipment: labels[r.shipment_id] || null, qty: Number(r.qty) });
  }
  return out;
}

async function productName(tx, upc) {
  if (await whExists(tx)) {
    const rows = await tx.query(
      `select product_name from wh.products where ltrim(upc, '0') = ltrim($1, '0') and upc <> '' limit 1`, [upc]
    );
    if (rows.length && rows[0].product_name) return rows[0].product_name;
  }
  const local = await tx.query(
    `select product_name from trk.renfrew_stock where ltrim(upc, '0') = ltrim($1, '0') and coalesce(product_name, '') <> ''
     union all
     select product_name from trk.renfrew_checks where ltrim(upc, '0') = ltrim($1, '0') and coalesce(product_name, '') <> ''
     limit 1`, [upc]
  );
  return local.length ? local[0].product_name : '';
}

// Shipment for a Renfrew count action: step 2 done, 4b still open, count list in sync with inventory
async function openCount(tx, shipmentId) {
  const id = cleanText(shipmentId, 300);
  await tx.query('select 1 from trk.shipments where shipment_id = $1 for update', [id]);
  const shipment = shipmentOut(await loadShipmentRow(tx, id));
  if (!shipment.steps['2']) throw new UserError('Step 2 "Qty Confirmed" must be done before the Renfrew count.');
  if (shipment.steps['4b']) throw new UserError('The Renfrew count is already complete. Undo step 4b to change it.');
  if (shipment.renfrewNA) throw new UserError('This shipment has no items for Renfrew.');
  await syncChecks(tx, id, await loadLines(tx, id));
  return { id, shipment };
}

// Count several shipments together: same supplier, step 2 done. Shipments whose 4b is already
// complete stay in the group (shown as done) but are not counted any more.
async function openCountGroup(tx, shipmentIds) {
  const ids = [...new Set((Array.isArray(shipmentIds) ? shipmentIds : []).map((x) => cleanText(x, 300)).filter(Boolean))];
  if (!ids.length) throw new UserError('Choose at least one shipment.');
  if (ids.length > 20) throw new UserError('Choose 20 shipments or fewer.');
  // Lock in a fixed order so two people counting overlapping groups cannot block each other
  for (const id of [...ids].sort()) await tx.query('select 1 from trk.shipments where shipment_id = $1 for update', [id]);
  const shipments = [];
  for (const id of ids) shipments.push(shipmentOut(await loadShipmentRow(tx, id)));
  if (shipments.some((s) => s.supplier !== shipments[0].supplier)) {
    throw new UserError('Only shipments from the same supplier can be counted together.');
  }
  // Oldest first: a UPC on several shipments fills the oldest one first
  shipments.sort((a, b) => (new Date(a.createdAt || 0) - new Date(b.createdAt || 0)) || (a.shipmentId < b.shipmentId ? -1 : 1));
  const open = [];
  for (const s of shipments) {
    if (!s.steps['2']) throw new UserError(`${s.name}: step 2 "Qty Confirmed" must be done before the Renfrew count.`);
    if (s.renfrewNA) throw new UserError(`${s.name}: this shipment has no items for Renfrew.`);
    if (s.steps['4b']) continue;
    await syncChecks(tx, s.shipmentId, await loadLines(tx, s.shipmentId));
    open.push(s);
  }
  return { shipments, open };
}

// Checks of the open shipments, oldest shipment first
async function groupChecks(tx, open) {
  const out = [];
  for (const s of open) out.push(...await loadChecks(tx, s.shipmentId));
  return out;
}

// One row per product in the group (lines without a UPC stay on their own)
function itemKey(c) { return normUpc(c.upc) || `${c.shipment_id}|${c.line_id}`; }

async function countGroupOut(tx, { shipments, open }) {
  const fresh = [];
  for (const s of shipments) fresh.push(shipmentOut(await loadShipmentRow(tx, s.shipmentId)));
  const items = [];
  const byKey = {};
  for (const c of await groupChecks(tx, open)) {
    const key = itemKey(c);
    let it = byKey[key];
    if (!it) {
      it = byKey[key] = { key, upc: c.upc || '', productName: c.product_name || '', expectedQty: 0, countedQty: 0, putQty: 0, lines: [] };
      items.push(it);
    }
    it.expectedQty += Number(c.expected_qty); it.countedQty += Number(c.counted_qty); it.putQty += Number(c.put_qty);
    it.lines.push({ shipmentId: c.shipment_id, lineId: c.line_id, expectedQty: Number(c.expected_qty), countedQty: Number(c.counted_qty), putQty: Number(c.put_qty) });
  }
  items.sort((a, b) => a.productName.localeCompare(b.productName));
  return { shipments: fresh, items };
}

// 4b completes by itself once every item is counted exactly
async function autoCompleteCount(tx, id, user) {
  const checks = await loadChecks(tx, id);
  const open = checks.filter((c) => Number(c.expected_qty) > 0 || Number(c.counted_qty) > 0);
  if (!open.length || open.some((c) => Number(c.counted_qty) !== Number(c.expected_qty))) return false;
  await setStep(tx, id, '4b', user);
  await logEvent(tx, id, '4b', 'DONE', user, 'All items counted');
  return true;
}

// ---------- Shopify transfer (Marine Drive -> Renfrew) ----------
// One transfer per shipment, created after step 4a and received from step 5.
// trk.shopify_transfers.status:
//   PENDING / CREATING / ERROR   being created / failed (retry with the Manager 2 password)
//   CREATED                      in transit in Shopify
//   RECEIVING / RECEIVE_ERROR    being received / failed (retry)
//   PARTIAL                      part received while 4b is still open (items arrive at different times)
//   RECEIVED                     received in Shopify (the last receive after 4b is complete)
//   UNLINKED                     detached by an admin; a new transfer can be created
// Every Shopify call runs outside the database transaction: the row is claimed first (status + attempt_at),
// so two people pressing at the same time cannot create two transfers. Retries are safe because the
// mutations carry idempotency keys and the transfer is tagged, so an earlier attempt is found and reused.
const CLAIM_STALE_MS = 5 * 60 * 1000;  // longer than an Edge Function can run
const normUpc = (v) => String(v || '').replace(/^0+/, '');

function transferOut(row) {
  if (!row || row.status === 'UNLINKED') return null;
  return {
    status: row.status,
    transferId: row.transfer_id || '',
    name: row.transfer_name || '',
    totalQty: Number(row.total_qty || 0),
    receivedQty: row.received_qty == null ? null : Number(row.received_qty),
    error: row.error || '',
    createdBy: row.created_by || '', createdAt: row.created_at,
    receivedBy: row.received_by || '', receivedAt: row.received_at,
    busy: (row.status === 'CREATING' || row.status === 'RECEIVING') && claimFresh(row)
  };
}

// Saved item list; rows written before the ::text::jsonb fix hold it as a JSON string
function transferLines(row) {
  const lines = typeof row.lines === 'string' ? JSON.parse(row.lines) : row.lines;
  return Array.isArray(lines) ? lines : [];
}

// Units counted toward the transfer (up to what was sent) that are not received in Shopify yet
function receivableQty(row, checks) {
  if (!row) return 0;
  const counted = {};
  for (const c of checks) counted[normUpc(c.upc)] = (counted[normUpc(c.upc)] || 0) + Number(c.counted_qty);
  return transferLines(row).reduce((n, l) => {
    const target = Math.min(l.qty, l.upcs.reduce((sum, upc) => sum + (counted[normUpc(upc)] || 0), 0));
    return n + Math.max(0, target - Number(l.received || 0));
  }, 0);
}

// Units already received in Shopify, per transfer line: the 4b count of those UPCs cannot go below it
async function receivedFloors(tx, shipmentId) {
  const row = await loadTransferRow(tx, shipmentId, false);
  if (!row || row.status === 'UNLINKED') return [];
  return transferLines(row).filter((l) => Number(l.received) > 0)
    .map((l) => ({ upcs: l.upcs.map(normUpc), received: Number(l.received), name: l.productName || l.upcs[0] }));
}

async function assertReceivedFloor(tx, shipmentId) {
  const floors = await receivedFloors(tx, shipmentId);
  if (!floors.length) return;
  const checks = await loadChecks(tx, shipmentId);
  for (const f of floors) {
    const counted = checks.filter((c) => f.upcs.includes(normUpc(c.upc))).reduce((n, c) => n + Number(c.counted_qty), 0);
    if (counted < f.received) {
      throw new UserError(`${f.name}: ${f.received} already received in Shopify, so the count cannot be lower than that.`);
    }
  }
}

function anyReceived(row) {
  return !!row && row.status !== 'UNLINKED' && (row.status === 'RECEIVED' || row.status === 'PARTIAL' || Number(row.received_qty) > 0);
}

function claimFresh(row) {
  return !!row.attempt_at && Date.now() - new Date(row.attempt_at).getTime() < CLAIM_STALE_MS;
}

async function loadTransferRow(tx, shipmentId, lock) {
  const rows = await tx.query(`select * from trk.shopify_transfers where shipment_id = $1${lock ? ' for update' : ''}`, [shipmentId]);
  return rows[0] || null;
}

function requireShopify(ctx) {
  if (!ctx.shopify) throw new UserError('Shopify is not connected. Ask an admin to add the Shopify settings.');
  if (ctx.shopify.configError) throw new UserError(ctx.shopify.configError);
  return ctx.shopify;
}

// Deterministic UUID-shaped key: the same shipment + transfer generation + purpose always gives the same key
async function stableKey(...parts) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(parts.join('|'))));
  const hex = Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// Start (or restart) a transfer for this shipment; returns true when there is something to create
async function queueTransfer(tx, shipmentId, user) {
  const row = await loadTransferRow(tx, shipmentId, true);
  if (!row) {
    await tx.query(
      `insert into trk.shopify_transfers (shipment_id, status, generation, created_by) values ($1, 'PENDING', 1, $2)`,
      [shipmentId, user]
    );
    return true;
  }
  if (row.status === 'UNLINKED') {
    await tx.query(
      `update trk.shopify_transfers set status = 'PENDING', generation = generation + 1, transfer_id = null, transfer_name = null,
         shipment_gid = null, lines = null, total_qty = null, received_qty = null, error = null, attempt_at = null,
         created_by = $2, created_at = null, received_by = null, received_at = null, updated_at = now()
       where shipment_id = $1`,
      [shipmentId, user]
    );
    return true;
  }
  if (row.status === 'PENDING' || row.status === 'ERROR' || (row.status === 'CREATING' && !claimFresh(row))) {
    await tx.query("update trk.shopify_transfers set status = 'PENDING', created_by = $2, updated_at = now() where shipment_id = $1", [shipmentId, user]);
    return true;
  }
  return false;
}

// Renfrew units per UPC (the larger of plan and actual allocation, as in the 4b count)
function renfrewItems(lines) {
  const byUpc = {};
  for (const l of lines) {
    if (!(l.renfrewQty > 0)) continue;
    const key = normUpc(l.upc);
    const item = byUpc[key] || (byUpc[key] = { upc: l.upc, productName: l.productName, qty: 0 });
    item.qty += l.renfrewQty;
  }
  return Object.values(byUpc);
}

// Creates the Shopify transfer for a PENDING row. Never throws for Shopify problems: they are saved on the row.
async function runCreateTransfer(db, ctx, shipmentId) {
  const claim = await db.transaction(async (tx) => {
    const row = await loadTransferRow(tx, shipmentId, true);
    if (!row || row.status !== 'PENDING') return null;
    const shipment = shipmentOut(await loadShipmentRow(tx, shipmentId));
    if (!shipment.steps['4a']) return null;
    const items = renfrewItems(await loadLines(tx, shipmentId));
    await tx.query("update trk.shopify_transfers set status = 'CREATING', attempt_at = now(), error = null, updated_at = now() where shipment_id = $1", [shipmentId]);
    return { row, shipment, items };
  });
  if (!claim) return;
  const { row, shipment, items } = claim;
  const generation = Number(row.generation);
  const known = { transferId: row.transfer_id || '', transferName: row.transfer_name || '' };
  try {
    const shopify = requireShopify(ctx);
    if (!items.length) throw new UserError('This shipment has no Renfrew items to transfer.');
    const missingUpc = items.filter((i) => !normUpc(i.upc));
    if (missingUpc.length) throw new UserError('No UPC for: ' + missingUpc.map((i) => i.productName || '(unnamed)').join(', '));

    // UPC -> Shopify inventory item; stop if any barcode is missing or used by more than one variant
    const variants = await shopify.variantsByBarcode(items.map((i) => i.upc));
    const problems = [];
    const byItem = {};
    for (const i of items) {
      const found = variants[i.upc] || [];
      if (!found.length) { problems.push(`${i.productName || i.upc} (${i.upc}): no Shopify product with this barcode`); continue; }
      if (found.length > 1) { problems.push(`${i.productName || i.upc} (${i.upc}): ${found.length} Shopify variants share this barcode`); continue; }
      const v = found[0];
      const line = byItem[v.inventoryItemId] || (byItem[v.inventoryItemId] = { inventoryItemId: v.inventoryItemId, upcs: [], productName: i.productName || v.name, label: i.productName || v.name, qty: 0 });
      line.upcs.push(i.upc);
      line.qty += i.qty;
    }
    if (problems.length) throw new UserError('Cannot create the Shopify transfer. ' + problems.join('; '));
    const lines = Object.values(byItem);
    const totalQty = lines.reduce((n, l) => n + l.qty, 0);

    // Reuse a transfer an earlier attempt already created
    const tag = 'trk-' + (await stableKey('tag', shipmentId, generation)).replace(/-/g, '').slice(0, 16);
    let transfer = known.transferId ? await shopify.getTransfer(known.transferId) : null;
    if (transfer && transfer.status === 'CANCELED') transfer = null;
    if (!transfer) transfer = await shopify.findTransferByTag(tag);
    if (!transfer) {
      transfer = await shopify.createTransfer({
        items: lines,
        referenceName: cleanText(`${shipment.supplier} ${shipment.name}`, 60),
        note: cleanText(`Receiving Tracker: ${shipment.supplier} · ${shipment.name}. Created at step 4a by ${row.created_by || ''}.`, 250),
        tag,
        key: await stableKey('transfer', shipmentId, generation)
      });
    }
    known.transferId = transfer.id;
    known.transferName = transfer.name;
    let shipped = transfer.shipments[0] || null;
    if (!shipped) {
      shipped = await shopify.createInTransitShipment({ transferId: transfer.id, items: lines, key: await stableKey('shipment', shipmentId, generation) });
    }
    await db.transaction(async (tx) => {
      await tx.query(
        `update trk.shopify_transfers set status = 'CREATED', transfer_id = $2, transfer_name = $3, shipment_gid = $4, lines = $5::text::jsonb,
           total_qty = $6::int, error = null, created_at = now(), updated_at = now()
         where shipment_id = $1`,
        [shipmentId, transfer.id, transfer.name, shipped.id, JSON.stringify(lines.map(({ label, ...l }) => l)), totalQty]
      );
      await logEvent(tx, shipmentId, '4a', 'SHOPIFY', row.created_by || SYSTEM_USER,
        `Shopify transfer ${transfer.name} created: ${totalQty} pcs Marine Drive → Renfrew (in transit)`);
    });
  } catch (error) {
    const message = transferErrorMessage(error);
    if (!(error && (error.name === 'UserError' || error.name === 'ShopifyError'))) console.error('runCreateTransfer', error);
    await db.transaction(async (tx) => {
      await tx.query(
        `update trk.shopify_transfers set status = 'ERROR', error = $2, transfer_id = nullif($3, ''), transfer_name = nullif($4, ''), updated_at = now()
         where shipment_id = $1`,
        [shipmentId, message, known.transferId, known.transferName]
      );
      await logEvent(tx, shipmentId, '4a', 'SHOPIFY_ERROR', row.created_by || SYSTEM_USER, message);
    });
  }
}

function transferErrorMessage(error) {
  if (error && (error.name === 'UserError' || error.name === 'ShopifyError')) return cleanText(error.message, 1000);
  return 'Unexpected error: ' + cleanText(error && error.message ? error.message : String(error), 300);
}

// Name of the Shopify product with this barcode; never throws (the name is only a suggestion)
async function shopifyProductName(shopify, upc) {
  try {
    const found = (await shopify.variantsByBarcode([upc]))[upc] || [];
    if (!found.length) return { productName: '', source: '' };
    return { productName: cleanText(found[0].name, 200), source: 'shopify', matches: found.length };
  } catch (error) {
    console.error('shopifyProductName', error);
    return { productName: '', source: '' };
  }
}

// Shopify actions run their own transactions (Shopify is called between them)
const SHOPIFY_ACTIONS = {
  // Create the transfer when step 4a was done before Shopify was connected, or retry after an error (Manager 2 password)
  async shopifyCreateTransfer(db, { shipmentId, password }, ctx) {
    const id = cleanText(shipmentId, 300);
    await db.transaction(async (tx) => {
      await checkAccess(tx, ctx);
      const user = requireUser(ctx);
      requireShopify(ctx);
      await tx.query('select 1 from trk.shipments where shipment_id = $1 for update', [id]);
      const shipment = shipmentOut(await loadShipmentRow(tx, id));
      if (!shipment.steps['4a']) throw new UserError('Step 4a "Listed Online" must be done first.');
      if (shipment.renfrewNA) throw new UserError('This shipment has no items for Renfrew.');
      const row = await loadTransferRow(tx, id, true);
      if (row && row.status !== 'UNLINKED' && row.status !== 'ERROR' && row.status !== 'PENDING' && !(row.status === 'CREATING' && !claimFresh(row))) {
        throw new UserError(row.status === 'CREATING' ? 'The Shopify transfer is being created. Refresh in a few minutes.' : `This shipment already has Shopify transfer ${row.transfer_name}.`);
      }
      await verifyPassword(tx, ctx, ['pw_step4a'], password, 'Manager 2 (Listed Online)');
      await queueTransfer(tx, id, user);
    });
    await runCreateTransfer(db, ctx, id);
    const result = await db.transaction((tx) => API.getShipment(tx, { shipmentId: id }));
    if (result.shopifyTransfer && result.shopifyTransfer.status === 'ERROR') throw new UserError(result.shopifyTransfer.error);
    return result;
  },

  // Step 5: receive the transfer at Renfrew with the quantities counted in 4b (no manager password, like step 5 itself)
  async shopifyReceiveTransfer(db, { shipmentId }, ctx) {
    const id = cleanText(shipmentId, 300);
    let shopify = null;
    const claim = await db.transaction(async (tx) => {
      await checkAccess(tx, ctx);
      const user = requireUser(ctx);
      shopify = requireShopify(ctx);
      await tx.query('select 1 from trk.shipments where shipment_id = $1 for update', [id]);
      const shipment = shipmentOut(await loadShipmentRow(tx, id));
      if (!shipment.steps['4a']) throw new UserError('Step 4a must be done before the transfer can be received.');
      const row = await loadTransferRow(tx, id, true);
      if (!row || row.status === 'UNLINKED' || !row.shipment_gid) throw new UserError('This shipment has no Shopify transfer in transit.');
      // Before 4b is complete only what was counted so far is received; the last receive comes after 4b
      const final = !!shipment.steps['4b'];
      if (row.status === 'RECEIVED' && final) throw new UserError(`Shopify transfer ${row.transfer_name} was already received by ${row.received_by}.`);
      if (row.status === 'RECEIVING' && claimFresh(row)) throw new UserError('This transfer is being received. Refresh in a few minutes.');
      const checks = await loadChecks(tx, id);
      if (!final && !receivableQty(row, checks)) throw new UserError('Nothing new to receive: every unit counted so far is already received in Shopify.');
      await tx.query("update trk.shopify_transfers set status = 'RECEIVING', attempt_at = now(), error = null, updated_at = now() where shipment_id = $1", [id]);
      return { row, checks, user, final };
    });
    const { row, checks, user, final } = claim;
    try {
      // Receive what was counted in 4b, up to what was sent; a shortage stays unreceived in Shopify
      const counted = {};
      for (const c of checks) counted[normUpc(c.upc)] = (counted[normUpc(c.upc)] || 0) + Number(c.counted_qty);
      const target = {};
      for (const l of transferLines(row)) {
        const n = l.upcs.reduce((sum, upc) => sum + (counted[normUpc(upc)] || 0), 0);
        target[l.inventoryItemId] = Math.min(l.qty, n);
      }
      const remote = await shopify.getShipment(row.shipment_gid);
      const items = [];
      let shipped = 0;
      let accepted = 0;
      for (const l of remote.lines) {
        shipped += l.quantity;
        const want = Math.max(0, (target[l.inventoryItemId] || 0) - l.accepted);
        const qty = Math.min(want, l.unreceived);
        accepted += l.accepted + qty;
        if (qty > 0) items.push({ shipmentLineItemId: l.id, qty });
      }
      if (items.length) {
        // The key follows the exact request, so a retry of the same request is not applied twice
        await shopify.receive({ shipmentId: row.shipment_gid, items, key: await stableKey('receive', id, row.generation, JSON.stringify(items)) });
      }
      // Remember what each line has received: the 4b count cannot go below it
      const acceptedByItem = {};
      for (const l of remote.lines) acceptedByItem[l.inventoryItemId] = (acceptedByItem[l.inventoryItemId] || 0) + l.accepted;
      for (const it of items) {
        const l = remote.lines.find((x) => x.id === it.shipmentLineItemId);
        acceptedByItem[l.inventoryItemId] += it.qty;
      }
      const lines = transferLines(row).map((l) => Object.assign({}, l, { received: acceptedByItem[l.inventoryItemId] || 0 }));
      const short = shipped - accepted;
      const status = final || short <= 0 ? 'RECEIVED' : 'PARTIAL';
      const note = status === 'PARTIAL'
        ? `Shopify transfer ${row.transfer_name}: ${accepted}/${shipped} pcs received at Renfrew so far (4b still open)`
        : `Shopify transfer ${row.transfer_name} received at Renfrew: ${accepted}/${shipped} pcs` +
          (short > 0 ? `; ${short} pcs not received (still open in Shopify)` : '');
      await db.transaction(async (tx) => {
        await tx.query(
          `update trk.shopify_transfers set status = $4, received_qty = $2::int, received_by = $3, received_at = now(), error = null,
             lines = $5::text::jsonb, updated_at = now()
           where shipment_id = $1`,
          [id, accepted, user, status, JSON.stringify(lines)]
        );
        await logEvent(tx, id, '5', 'SHOPIFY', user, note);
      });
    } catch (error) {
      const message = transferErrorMessage(error);
      if (!(error && (error.name === 'UserError' || error.name === 'ShopifyError'))) console.error('shopifyReceiveTransfer', error);
      await db.transaction(async (tx) => {
        await tx.query("update trk.shopify_transfers set status = 'RECEIVE_ERROR', error = $2, updated_at = now() where shipment_id = $1", [id, message]);
        await logEvent(tx, id, '5', 'SHOPIFY_ERROR', user, message);
      });
      throw new UserError(message);
    }
    return db.transaction((tx) => API.getShipment(tx, { shipmentId: id }));
  },

  // Settings page: check the Shopify settings and sign-in without changing anything
  async shopifyTestConnection(db, args, ctx) {
    await db.transaction(async (tx) => {
      await checkAccess(tx, ctx);
      requireUser(ctx);
    });
    const shopify = requireShopify(ctx);
    try {
      const r = await shopify.testConnection();
      return { ok: true, shopName: r.shopName, domain: r.domain };
    } catch (error) {
      throw new UserError(transferErrorMessage(error));
    }
  },

  // Detach the transfer (after canceling it in Shopify) so a new one can be created (admin password)
  async shopifyUnlinkTransfer(db, { shipmentId, adminPassword, note }, ctx) {
    const id = cleanText(shipmentId, 300);
    await db.transaction(async (tx) => {
      await checkAccess(tx, ctx);
      const user = requireUser(ctx);
      const row = await loadTransferRow(tx, id, true);
      if (!row || row.status === 'UNLINKED') throw new UserError('This shipment has no Shopify transfer.');
      if (anyReceived(row)) throw new UserError('This transfer was already (partly) received in Shopify and cannot be unlinked.');
      if ((row.status === 'CREATING' || row.status === 'RECEIVING') && claimFresh(row)) throw new UserError('Shopify is busy with this transfer. Try again in a few minutes.');
      await verifyPassword(tx, ctx, await adminKeys(tx), adminPassword, 'manager');
      await tx.query("update trk.shopify_transfers set status = 'UNLINKED', updated_at = now() where shipment_id = $1", [id]);
      await logEvent(tx, id, '4a', 'SHOPIFY_UNLINK', user,
        cleanText(`Unlinked Shopify transfer ${row.transfer_name || '(not created)'}` + (note ? ' · ' + note : ''), 500));
    });
    return db.transaction((tx) => API.getShipment(tx, { shipmentId: id }));
  }
};

// ---------- API ----------

const API = {
  async ping(tx, args, ctx) {
    const rows = await tx.query('select key from trk.settings where key = any(array(select json_array_elements_text($1::text::json)))', [JSON.stringify(PASSWORD_KEYS)]);
    const shopify = ctx.shopify
      ? { connected: !ctx.shopify.configError, store: ctx.shopify.store, error: ctx.shopify.configError || '' }
      : { connected: false, store: '', error: '' };
    return { ok: true, passwordsSet: rows.map((r) => r.key), shopify };
  },

  // Light status for the inventory system's Qty Confirmed button
  async getStatus(tx, { shipmentId }) {
    const id = cleanText(shipmentId, 300);
    const tracked = await ensureShipment(tx, id);
    if (!tracked) return { tracked: false, ignored: false };
    if (tracked.ignored) return { tracked: false, ignored: true };
    const shipment = shipmentOut(await loadShipmentRow(tx, id));
    return { tracked: true, ignored: false, steps: shipment.steps, nextSteps: shipment.nextSteps, done: shipment.done };
  },

  // Reminder lights: how many open shipments can do each step now (same rule as "Next step" on the list)
  async taskCounts(tx) {
    const counts = { '3': 0, '4a': 0, '4b': 0, '5': 0 };
    for (const s of await API.listShipments(tx, { filter: 'open' })) {
      for (const k of s.nextSteps) if (k in counts) counts[k] += 1;
      if (s.shelveNow && !s.nextSteps.includes('5')) counts['5'] += 1;
    }
    return { counts };
  },

  async listShipments(tx, { filter = 'open' }) {
    await syncShipments(tx);
    const wh = await whExists(tx);
    const where = filter === 'done' ? 't.s5_at is not null' : filter === 'all' ? 'true' : 't.s5_at is null';
    const rows = await tx.query(
      `select ${shipmentColumns(wh)}, coalesce(agg.line_count, 0) as line_count,
              coalesce(agg.expected_units, 0) as expected_units, coalesce(agg.received_units, 0) as received_units,
              greatest(coalesce(s.created_at, t.created_at), t.s2_at, t.s3_at, t.s4a_at, t.s4b_at, t.s5_at,
                       (select max(e.at) from trk.events e where e.shipment_id = t.shipment_id)) as last_updated
       from trk.shipments t ${whJoin(wh)}
       left join lateral (
         ${wh ? `select count(*) as line_count, sum(expected_qty) as expected_units, sum(received_qty) as received_units
          from wh.shipment_lines l where l.shipment_id = t.shipment_id`
              : 'select 0 as line_count, 0 as expected_units, 0 as received_units'}
       ) agg on true
       where not t.ignored and ${where}
       order by last_updated desc nulls last, t.shipment_id
       limit 300`
    );
    return rows.map((r) => Object.assign(shipmentOut(r), {
      updatedAt: r.last_updated,
      lineCount: Number(r.line_count),
      expectedUnits: Number(r.expected_units),
      receivedUnits: Number(r.received_units)
    }));
  },

  async getShipment(tx, { shipmentId }) {
    const id = cleanText(shipmentId, 300);
    let shipment = shipmentOut(await loadShipmentRow(tx, id));
    const lines = await loadLines(tx, id);
    if (shipment.steps['2'] && !shipment.steps['4b'] && !shipment.renfrewNA) {
      await syncChecks(tx, id, lines);
      shipment = shipmentOut(await loadShipmentRow(tx, id));
    }
    const events = await tx.query(
      'select step, action, by_name, note, at from trk.events where shipment_id = $1 order by at desc, id desc limit 100', [id]
    );
    const checks = await loadChecks(tx, id);
    const stock = await tx.query(
      `select st.* from trk.renfrew_stock st join trk.renfrew_locations loc on loc.code = st.location_code
       where st.shipment_id = $1 order by loc.sort, st.location_code, st.product_name`, [id]
    );
    const labels = await shipmentLabels(tx, [id]);
    const transferRow = await loadTransferRow(tx, id, false);
    const transfer = transferOut(transferRow);
    // Counted units not received in Shopify yet (the Receive button)
    if (transfer) transfer.receivable = receivableQty(transferRow, checks);
    const lineById = {};
    for (const l of lines) lineById[l.lineId] = l;
    return {
      shipment,
      lines,
      events: events.map((e) => ({ step: e.step, action: e.action, by: e.by_name || '', note: e.note || '', at: e.at })),
      checks: checks.map((c) => {
        const line = lineById[c.line_id];
        const inventoryQty = line ? line.renfrewQty : 0;
        return {
          lineId: c.line_id, upc: c.upc || '', productName: c.product_name || '',
          expectedQty: Number(c.expected_qty), countedQty: Number(c.counted_qty), putQty: Number(c.put_qty),
          // Inventory system changed the Renfrew qty after the count was completed
          inventoryQty, changed: !!shipment.steps['4b'] && inventoryQty !== Number(c.expected_qty)
        };
      }),
      stock: stock.map((r) => stockOut(r, labels)),
      shopifyTransfer: transfer
    };
  },

  // Renfrew count: one scan = +1 on the first matching item that is not full yet; saved immediately
  async countScan(tx, { shipmentId, upc }, ctx) {
    const user = requireUser(ctx);
    upc = cleanUpc(upc);
    if (!upc) throw new UserError('Enter or scan a UPC.');
    const { id } = await openCount(tx, shipmentId);
    const matches = (await loadChecks(tx, id)).filter((c) => sameUpc(c.upc, upc));
    if (!matches.length) throw new UserError(`This UPC is not on the Renfrew list: ${upc}`, 'NOT_ON_LIST');
    const target = matches.find((c) => Number(c.counted_qty) < Number(c.expected_qty)) || matches[matches.length - 1];
    await tx.query('update trk.renfrew_checks set counted_qty = counted_qty + 1 where shipment_id = $1 and line_id = $2', [id, target.line_id]);
    const completed = await autoCompleteCount(tx, id, user);
    return Object.assign(await API.getShipment(tx, { shipmentId: id }), {
      scanned: { lineId: target.line_id, productName: target.product_name || '', counted: Number(target.counted_qty) + 1, expected: Number(target.expected_qty) },
      completed
    });
  },

  // Renfrew count: set counts directly (typed quantities, "all match")
  async setCounts(tx, { shipmentId, counts }, ctx) {
    const user = requireUser(ctx);
    const { id } = await openCount(tx, shipmentId);
    const byLine = {};
    for (const c of await loadChecks(tx, id)) byLine[c.line_id] = c;
    for (const c of Array.isArray(counts) ? counts : []) {
      const check = byLine[String(c.lineId)];
      if (!check) throw new UserError('This item is not on the Renfrew list.');
      const counted = wholeNumber(c.counted, 'Counted qty');
      if (counted < Number(check.put_qty)) {
        throw new UserError(`${check.product_name || check.upc}: ${check.put_qty} already put away, so the count cannot be lower than that.`);
      }
      await tx.query('update trk.renfrew_checks set counted_qty = $3::int where shipment_id = $1 and line_id = $2', [id, check.line_id, counted]);
    }
    await assertReceivedFloor(tx, id);
    const completed = await autoCompleteCount(tx, id, user);
    return Object.assign(await API.getShipment(tx, { shipmentId: id }), { completed });
  },

  // Count several shipments of one supplier together (same rules as one shipment, per shipment)
  async getCountGroup(tx, { shipmentIds }) {
    return countGroupOut(tx, await openCountGroup(tx, shipmentIds));
  },

  async countScanGroup(tx, { shipmentIds, upc }, ctx) {
    const user = requireUser(ctx);
    upc = cleanUpc(upc);
    if (!upc) throw new UserError('Enter or scan a UPC.');
    const group = await openCountGroup(tx, shipmentIds);
    const matches = (await groupChecks(tx, group.open)).filter((c) => sameUpc(c.upc, upc));
    if (!matches.length) {
      const done = group.shipments.filter((s) => s.steps['4b']).map((s) => s.shipmentId);
      for (const id of done) {
        if ((await loadChecks(tx, id)).some((c) => sameUpc(c.upc, upc))) {
          throw new UserError(`${upc}: the 4b count of its shipment is already complete.`, 'NOT_ON_LIST');
        }
      }
      throw new UserError(`This UPC is not on the Renfrew list: ${upc}`, 'NOT_ON_LIST');
    }
    // Oldest shipment first: fill it up to the expected qty, extra goes to the last one
    const target = matches.find((c) => Number(c.counted_qty) < Number(c.expected_qty)) || matches[matches.length - 1];
    await tx.query('update trk.renfrew_checks set counted_qty = counted_qty + 1 where shipment_id = $1 and line_id = $2', [target.shipment_id, target.line_id]);
    const completed = await autoCompleteCount(tx, target.shipment_id, user);
    return Object.assign(await countGroupOut(tx, await openCountGroup(tx, shipmentIds)), {
      scanned: { key: itemKey(target), shipmentId: target.shipment_id, productName: target.product_name || '' },
      completed: completed ? [target.shipment_id] : []
    });
  },

  // counts: [{ key, counted }] with the total for the item across the open shipments
  async setCountsGroup(tx, { shipmentIds, counts }, ctx) {
    const user = requireUser(ctx);
    const group = await openCountGroup(tx, shipmentIds);
    const checks = await groupChecks(tx, group.open);
    const floors = {};
    for (const s of group.open) floors[s.shipmentId] = await receivedFloors(tx, s.shipmentId);
    const touched = new Set();
    for (const c of Array.isArray(counts) ? counts : []) {
      const key = String(c.key);
      const lines = checks.filter((x) => itemKey(x) === key);
      if (!lines.length) throw new UserError('This item is not on the Renfrew list.');
      const total = wholeNumber(c.counted, 'Counted qty');
      // Each line keeps at least what was put away, and each shipment at least what Shopify already received
      const alloc = lines.map((x) => Number(x.put_qty));
      for (const sid of new Set(lines.map((x) => x.shipment_id))) {
        for (const f of floors[sid] || []) {
          if (!f.upcs.includes(normUpc(lines[0].upc))) continue;
          const idx = lines.map((x, i) => i).filter((i) => lines[i].shipment_id === sid);
          // Other UPCs of the same Shopify item keep their counts
          const others = checks.filter((x) => x.shipment_id === sid && itemKey(x) !== key && f.upcs.includes(normUpc(x.upc)))
            .reduce((n, x) => n + Number(x.counted_qty), 0);
          const need = f.received - others - idx.reduce((n, i) => n + alloc[i], 0);
          if (need > 0) alloc[idx[0]] += need;
        }
      }
      const floor = alloc.reduce((n, a) => n + a, 0);
      if (total < floor) {
        const put = lines.reduce((n, x) => n + Number(x.put_qty), 0);
        throw new UserError(`${lines[0].product_name || lines[0].upc}: ${floor} already ${floor > put ? 'received in Shopify or put away' : 'put away'}, so the count cannot be lower than that.`);
      }
      // The rest fills the oldest shipment first
      let rest = total - floor;
      lines.forEach((x, i) => {
        const add = Math.min(rest, Math.max(0, Number(x.expected_qty) - alloc[i]));
        alloc[i] += add; rest -= add;
      });
      alloc[alloc.length - 1] += rest;
      for (let i = 0; i < lines.length; i++) {
        if (alloc[i] === Number(lines[i].counted_qty)) continue;
        await tx.query('update trk.renfrew_checks set counted_qty = $3::int where shipment_id = $1 and line_id = $2',
          [lines[i].shipment_id, lines[i].line_id, alloc[i]]);
        touched.add(lines[i].shipment_id);
      }
    }
    for (const id of touched) await assertReceivedFloor(tx, id);
    const completed = [];
    for (const id of touched) if (await autoCompleteCount(tx, id, user)) completed.push(id);
    return Object.assign(await countGroupOut(tx, await openCountGroup(tx, shipmentIds)), { completed });
  },

  // Complete 4b on every open shipment of the group; one note is saved on each shipment that does not match
  async completeCountGroup(tx, { shipmentIds, note }, ctx) {
    requireUser(ctx);
    const group = await openCountGroup(tx, shipmentIds);
    note = cleanText(note, 500);
    const checks = await groupChecks(tx, group.open);
    const short = group.open.filter((s) => checks.some((c) => c.shipment_id === s.shipmentId && Number(c.counted_qty) !== Number(c.expected_qty)));
    if (short.length && !note) {
      throw new UserError(`${short.map((s) => s.name).join(', ')}: quantities do not match the expected qty. Please add a note.`, 'NEED_NOTE');
    }
    for (const s of group.open) {
      const mismatch = short.includes(s);
      await API.completeStep(tx, { shipmentId: s.shipmentId, step: '4b', note: mismatch ? note : '' }, ctx);
    }
    return Object.assign(await countGroupOut(tx, await openCountGroup(tx, shipmentIds)), { completed: group.open.map((s) => s.shipmentId) });
  },

  async completeStep(tx, { shipmentId, step, password, note, force }, ctx) {
    const user = requireUser(ctx);
    step = String(step || '');
    if (!STEP_COL[step]) throw new UserError('Invalid step: ' + step);
    const id = cleanText(shipmentId, 300);
    const tracked = await ensureShipment(tx, id);
    if (tracked && tracked.ignored) throw new UserError('This shipment is not tracked by the Receiving Tracker.', 'IGNORED');
    await tx.query('select 1 from trk.shipments where shipment_id = $1 for update', [id]);
    const shipment = shipmentOut(await loadShipmentRow(tx, id));
    if (shipment.steps[step]) {
      throw new UserError(`Step ${step} "${STEP_LABELS[step]}" was already completed by ${shipment.steps[step].by}.`);
    }
    if (shipment.renfrewNA && (step === '4b' || step === '5')) throw new UserError('This shipment has no items for Renfrew, so this step is not needed.');
    const has = (k) => !!shipment.steps[k] || (shipment.renfrewNA && (k === '4b' || k === '5'));
    const missing = PREREQ[step].filter((p) => !has(p));
    if (missing.length) {
      const need = missing.map((s) => `${s} "${STEP_LABELS[s]}"`).join(', ');
      throw new UserError(`Step ${step} is not available yet. Complete first: ${need}.`);
    }
    note = cleanText(note, 500);

    if (STEP_PASSWORD[step]) await verifyPassword(tx, ctx, [STEP_PASSWORD[step][0]], password, STEP_PASSWORD[step][1]);
    if (step === '3' && shipment.whStatus !== 'FINALIZED' && !force) {
      throw new UserError('This shipment is not finalized in the inventory system yet. Confirm inventory anyway?', 'CONFIRM');
    }

    if (step === '4b') {
      // Complete (or close with a shortage) using the saved counts
      await syncChecks(tx, id, await loadLines(tx, id));
      const mismatches = (await loadChecks(tx, id)).filter((c) => Number(c.counted_qty) !== Number(c.expected_qty));
      if (mismatches.length && !note) {
        throw new UserError(`${mismatches.length} item(s) do not match the expected qty. Please add a note.`, 'NEED_NOTE');
      }
      await tx.query('update trk.shipments set s4b_note = $2 where shipment_id = $1', [id, note || null]);
    }

    if (step === '5') {
      const unput = await tx.query(
        'select coalesce(sum(counted_qty - put_qty), 0) as n from trk.renfrew_checks where shipment_id = $1', [id]
      );
      const pending = await tx.query(
        'select coalesce(sum(qty), 0) as n from trk.renfrew_stock where shipment_id = $1 and location_code = $2', [id, PENDING]
      );
      const unputQty = Number(unput[0].n);
      const pendingQty = Number(pending[0].n);
      const transfer = transferOut(await loadTransferRow(tx, id, false));
      const notReceived = !!transfer && transfer.status !== 'RECEIVED';
      if ((unputQty > 0 || pendingQty > 0 || notReceived) && !force) {
        const parts = [];
        if (unputQty > 0) parts.push(`${unputQty} unit(s) not put away yet`);
        if (pendingQty > 0) parts.push(`${pendingQty} unit(s) still in Pending (not scanned to the store floor)`);
        if (notReceived) parts.push(`Shopify transfer${transfer.name ? ' ' + transfer.name : ''} is not marked received yet`);
        throw new UserError(parts.join('; ') + '. Complete and hide this shipment anyway?', 'CONFIRM');
      }
      await tx.query('update trk.shipments set s5_note = $2 where shipment_id = $1', [id, note || null]);
    }

    await setStep(tx, id, step, user);
    await logEvent(tx, id, step, force ? 'DONE_FORCED' : 'DONE', user, note);

    // Renfrew items: create the Shopify transfer Marine Drive -> Renfrew once this step is saved
    if (step === '4a' && !shipment.renfrewNA && ctx.shopify && await queueTransfer(tx, id, user)) {
      ctx.after(async (db) => {
        await runCreateTransfer(db, ctx, id);
        return db.transaction((t) => API.getShipment(t, { shipmentId: id }));
      });
    }

    // No Renfrew items: 4a finishes the shipment
    if (step === '4a' && shipment.renfrewNA) {
      for (const s of ['4b', '5']) {
        await setStep(tx, id, s, SYSTEM_USER);
        await logEvent(tx, id, s, 'AUTO', SYSTEM_USER, 'No Renfrew items');
      }
    }
    return API.getShipment(tx, { shipmentId: id });
  },

  async undoStep(tx, { shipmentId, step, password, note }, ctx) {
    const user = requireUser(ctx);
    step = String(step || '');
    if (!STEP_COL[step]) throw new UserError('Invalid step: ' + step);
    const id = cleanText(shipmentId, 300);
    await tx.query('select 1 from trk.shipments where shipment_id = $1 for update', [id]);
    const row = await loadShipmentRow(tx, id);
    const shipment = shipmentOut(row);
    if (!shipment.steps[step]) throw new UserError(`Step ${step} is not completed; nothing to undo.`);
    // 4b/5 that were skipped automatically (no Renfrew items) are undone together with 4a
    const autoNA = step === '4a' && row.s5_by === SYSTEM_USER && row.s4b_by === SYSTEM_USER;
    const blocking = LATER[step].filter((s) => shipment.steps[s] && !(autoNA && s === '5'));
    if (blocking.length) throw new UserError(`Undo the later step(s) first: ${blocking.join(', ')}.`);
    if (step === '4a' && anyReceived(await loadTransferRow(tx, id, false))) {
      throw new UserError('The Shopify transfer was already (partly) received at Renfrew, so step 4a cannot be undone.');
    }
    if (STEP_PASSWORD[step]) await verifyPassword(tx, ctx, [STEP_PASSWORD[step][0]], password, STEP_PASSWORD[step][1]);
    if (step === '4b') await tx.query('update trk.shipments set s4b_note = null where shipment_id = $1', [id]);
    if (step === '5') await tx.query('update trk.shipments set s5_note = null where shipment_id = $1', [id]);
    if (autoNA) {
      await clearStep(tx, id, '5');
      await clearStep(tx, id, '4b');
    }
    await clearStep(tx, id, step);
    await logEvent(tx, id, step, 'UNDO', user, cleanText(note, 500));
    return API.getShipment(tx, { shipmentId: id });
  },

  // Scan a UPC: which shipments it belongs to (open first) + Renfrew stock locations
  async searchUpc(tx, { upc }) {
    upc = cleanUpc(upc);
    if (!upc) throw new UserError('Enter or scan a UPC.');
    await syncShipments(tx);
    const wh = await whExists(tx);
    let lines = [];
    if (wh) {
      lines = await tx.query(
        `select ${shipmentColumns(true)}, l.line_id, p.product_name, p.upc, l.expected_qty, l.received_qty,
                l.required_po_qty, l.required_renfrew_qty
         from wh.products p
         join wh.shipment_lines l on l.product_id = p.product_id
         join trk.shipments t on t.shipment_id = l.shipment_id and not t.ignored
         ${whJoin(true)}
         where ltrim(p.upc, '0') = ltrim($1, '0') and p.upc <> ''
         order by (t.s5_at is not null), coalesce(s.created_at, t.created_at) desc
         limit 100`,
        [upc]
      );
    }
    const stockRows = await tx.query(
      `select st.* from trk.renfrew_stock st join trk.renfrew_locations loc on loc.code = st.location_code
       where ltrim(st.upc, '0') = ltrim($1, '0') order by loc.sort, st.location_code, st.id`, [upc]
    );
    const toPut = await tx.query(
      `select c.* from trk.renfrew_checks c where ltrim(c.upc, '0') = ltrim($1, '0') and c.counted_qty > c.put_qty`, [upc]
    );
    const labels = await shipmentLabels(tx, stockRows.map((r) => r.shipment_id).concat(toPut.map((r) => r.shipment_id)));
    return {
      upc,
      productName: lines.length ? lines[0].product_name : await productName(tx, upc),
      shipments: lines.map((r) => Object.assign(shipmentOut(r), {
        line: {
          lineId: r.line_id, productName: r.product_name || '', upc: r.upc || '',
          expectedQty: Number(r.expected_qty || 0), receivedQty: Number(r.received_qty || 0),
          poQty: Number(r.required_po_qty || 0), renfrewQty: Number(r.required_renfrew_qty || 0),
          marineQty: Math.max(0, Number(r.expected_qty || 0) - Number(r.required_po_qty || 0) - Number(r.required_renfrew_qty || 0))
        }
      })),
      stock: mergeStock(stockRows, labels),
      toPutaway: toPut.map((c) => ({
        shipmentId: c.shipment_id, shipment: labels[c.shipment_id] || null, lineId: c.line_id,
        upc: c.upc, productName: c.product_name || '', remaining: Number(c.counted_qty) - Number(c.put_qty)
      }))
    };
  },

  // ---------- Renfrew stock ----------

  async renfrewMap(tx) {
    // Racks in their set order; boxes in natural order (N-1, N-2, ... N-10)
    const locations = await tx.query(
      `select loc.*, coalesce(r.name, loc.rack) as rack_name, coalesce(r.sort, loc.sort) as rack_sort
       from trk.renfrew_locations loc left join trk.racks r on r.rack = loc.rack
       where loc.active
       order by rack_sort, loc.rack, coalesce(substring(loc.code from '-(\\d+)$')::int, 0), loc.code`
    );
    const stock = await tx.query(
      `select st.* from trk.renfrew_stock st join trk.renfrew_locations loc on loc.code = st.location_code
       where loc.active order by st.location_code, st.product_name, st.upc, st.id`
    );
    const labels = await shipmentLabels(tx, stock.map((r) => r.shipment_id));
    const byCode = {};
    for (const item of mergeStock(stock, labels)) (byCode[item.locationCode] = byCode[item.locationCode] || []).push(item);
    const racks = [];
    const rackIndex = {};
    for (const loc of locations) {
      if (!rackIndex[loc.rack]) {
        rackIndex[loc.rack] = { rack: loc.rack, name: loc.rack_name, sort: Number(loc.rack_sort), cells: [] };
        racks.push(rackIndex[loc.rack]);
      }
      const items = byCode[loc.code] || [];
      rackIndex[loc.rack].cells.push({
        code: loc.code,
        note: loc.note || '',
        items,
        totalQty: items.reduce((n, i) => n + i.qty, 0)
      });
    }
    return { racks, defaultBox: await defaultBox(tx), toPutaway: await API.renfrewToPutaway(tx) };
  },

  // Counted items not put away yet, with the suggested split:
  //   Pending: 1 unit, unless this UPC is already in Pending or this shipment already sent one there
  //   The rest: the box this UPC is in now (or was last put in), if that box is still active;
  //   otherwise the default box (first box of the Main Rack)
  async renfrewToPutaway(tx) {
    const mainBox = await defaultBox(tx);
    const rows = await tx.query(
      `select c.*,
              (select st.location_code from trk.renfrew_stock st join trk.renfrew_locations l on l.code = st.location_code and l.active
                where ltrim(st.upc, '0') = ltrim(c.upc, '0') and st.location_code <> 'PENDING'
                order by st.updated_at desc limit 1) as current_loc,
              (select m.to_code from trk.renfrew_moves m join trk.renfrew_locations l on l.code = m.to_code and l.active
                where ltrim(m.upc, '0') = ltrim(c.upc, '0') and m.to_code <> 'PENDING'
                order by m.at desc, m.id desc limit 1) as last_loc,
              exists (select 1 from trk.renfrew_stock p where p.location_code = 'PENDING' and ltrim(p.upc, '0') = ltrim(c.upc, '0')) as in_pending,
              exists (select 1 from trk.renfrew_moves m where m.shipment_id = c.shipment_id and m.to_code = 'PENDING'
                        and ltrim(m.upc, '0') = ltrim(c.upc, '0')) as sent_pending
       from trk.renfrew_checks c join trk.shipments t on t.shipment_id = c.shipment_id
       where c.counted_qty > c.put_qty order by t.s2_at, c.product_name`
    );
    const labels = await shipmentLabels(tx, rows.map((r) => r.shipment_id));
    // Within one batch, only the first line of a UPC gets the Pending unit
    const pendingGiven = new Set();
    return rows.map((c) => {
      const remaining = Number(c.counted_qty) - Number(c.put_qty);
      const key = String(c.upc || '').replace(/^0+/, '');
      const pendingQty = !c.in_pending && !c.sent_pending && !pendingGiven.has(key) ? Math.min(1, remaining) : 0;
      if (pendingQty) pendingGiven.add(key);
      return {
        shipmentId: c.shipment_id, shipment: labels[c.shipment_id] || null, lineId: c.line_id,
        upc: c.upc || '', productName: c.product_name || '', remaining,
        suggestPending: pendingQty,
        suggestLocation: c.current_loc || c.last_loc || mainBox
      };
    });
  },

  // Put away: items = [{ shipmentId, lineId, qty, locationCode }]
  async renfrewPutaway(tx, { items }, ctx) {
    const user = requireUser(ctx);
    if (!Array.isArray(items) || !items.length) throw new UserError('Nothing to put away.');
    for (const item of items) {
      const qty = wholeNumber(item.qty, 'Put-away qty', { min: 1 });
      const loc = await requireLocation(tx, item.locationCode);
      const rows = await tx.query(
        `update trk.renfrew_checks set put_qty = put_qty + $3::int
         where shipment_id = $1 and line_id = $2 and counted_qty - put_qty >= $3::int returning *`,
        [cleanText(item.shipmentId, 300), cleanText(item.lineId, 60), qty]
      );
      if (!rows.length) throw new UserError('Put-away qty is more than what is left to put away. Refresh and try again.');
      const c = rows[0];
      await addStock(tx, { locationCode: loc.code, upc: c.upc, productName: c.product_name, shipmentId: c.shipment_id, qty });
      await logMove(tx, { upc: c.upc, productName: c.product_name, shipmentId: c.shipment_id, from: 'ARRIVAL', to: loc.code, qty, reason: 'PUTAWAY', user });
    }
    return API.renfrewMap(tx);
  },

  async renfrewMove(tx, { locationCode, upc, toCode, qty }, ctx) {
    const user = requireUser(ctx);
    qty = wholeNumber(qty, 'Qty', { min: 1 });
    const from = await requireLocation(tx, locationCode);
    const to = await requireLocation(tx, toCode);
    if (from.code === to.code) throw new UserError('Source and destination are the same location.');
    const { portions } = await takeFromLocation(tx, from.code, cleanUpc(upc), qty);
    for (const { row, qty: n } of portions) {
      await addStock(tx, { locationCode: to.code, upc: row.upc, productName: row.product_name, shipmentId: row.shipment_id, qty: n });
      await logMove(tx, { upc: row.upc, productName: row.product_name, shipmentId: row.shipment_id, from: from.code, to: to.code, qty: n, reason: 'MOVE', user });
    }
    return API.renfrewMap(tx);
  },

  async renfrewRemove(tx, { locationCode, upc, qty, reason, note }, ctx) {
    const user = requireUser(ctx);
    qty = wholeNumber(qty, 'Qty', { min: 1 });
    reason = REMOVE_REASONS[reason] ? reason : 'OTHER';
    const from = await requireLocation(tx, locationCode);
    const { portions } = await takeFromLocation(tx, from.code, cleanUpc(upc), qty);
    for (const { row, qty: n } of portions) {
      await logMove(tx, {
        upc: row.upc, productName: row.product_name, shipmentId: row.shipment_id, from: from.code,
        to: reason === 'TO_STORE' ? 'STORE' : null, qty: n, reason: reason + (note ? ': ' + cleanText(note, 200) : ''), user
      });
    }
    return API.renfrewMap(tx);
  },

  // Items not from any shipment: one item ({ upc, locationCode, qty, productName }),
  // or a batch scan ({ items: [{ upc, locationCode, qty, productName }] }), all saved together
  async renfrewAdd(tx, args, ctx) {
    const user = requireUser(ctx);
    const items = Array.isArray(args.items) ? args.items : [args];
    if (!items.length) throw new UserError('Nothing to add.');
    if (items.length > 500) throw new UserError('Too many items at once (max 500).');
    for (const item of items) {
      const upc = cleanUpc(item.upc);
      if (!upc) throw new UserError('Enter or scan a UPC.');
      const qty = wholeNumber(item.qty, 'Qty', { min: 1 });
      const loc = await requireLocation(tx, item.locationCode);
      const productNameValue = cleanText(item.productName, 200) || await productName(tx, upc);
      await addStock(tx, { locationCode: loc.code, upc, productName: productNameValue, shipmentId: '', qty });
      await logMove(tx, { upc, productName: productNameValue, shipmentId: '', from: null, to: loc.code, qty, reason: 'ADD', user });
    }
    return API.renfrewMap(tx);
  },

  // Step 5: scan a UPC to move an item out of Pending (onto the store floor)
  async renfrewScanOut(tx, { upc, qty, shipmentId }, ctx) {
    const user = requireUser(ctx);
    upc = cleanUpc(upc);
    if (!upc) throw new UserError('Enter or scan a UPC.');
    qty = wholeNumber(qty == null ? 1 : qty, 'Qty', { min: 1 });
    let taken;
    try {
      taken = await takeFromLocation(tx, PENDING, upc, qty, cleanText(shipmentId, 300));
    } catch (error) {
      if (error.code === 'NOT_FOUND') throw new UserError(`This item is not in Pending (${upc}).`, 'NOT_FOUND');
      throw error;
    }
    for (const { row, qty: n } of taken.portions) {
      await logMove(tx, { upc: row.upc, productName: row.product_name, shipmentId: row.shipment_id, from: PENDING, to: 'STORE', qty: n, reason: 'TO_STORE', user });
    }
    const labels = await shipmentLabels(tx, taken.portions.map((p) => p.row.shipment_id));
    const warnings = [...new Set(taken.portions.map((p) => p.row.shipment_id))]
      .filter((sid) => sid && labels[sid] && !labels[sid].step4a)
      .map((sid) => `${labels[sid].supplier} ${labels[sid].name} has not completed 4a "Listed Online"`);
    return {
      productName: taken.portions[0].row.product_name || '',
      taken: taken.portions.map((p) => ({ shipmentId: p.row.shipment_id, productName: p.row.product_name || '', qty: p.qty, shipment: labels[p.row.shipment_id] || null })),
      remainingForUpc: taken.available - qty,
      warnings
    };
  },

  async renfrewMoves(tx, { upc, limit }) {
    const n = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const value = cleanUpc(upc);
    const rows = value
      ? await tx.query(`select * from trk.renfrew_moves where ltrim(upc, '0') = ltrim($1, '0') order by at desc, id desc limit ${n}`, [value])
      : await tx.query(`select * from trk.renfrew_moves order by at desc, id desc limit ${n}`);
    const labels = await shipmentLabels(tx, rows.map((r) => r.shipment_id));
    return rows.map((r) => ({
      upc: r.upc, productName: r.product_name || '', shipmentId: r.shipment_id || '', shipment: labels[r.shipment_id] || null,
      from: r.from_code || '', to: r.to_code || '', qty: Number(r.qty), reason: r.reason, by: r.by_name || '', at: r.at
    }));
  },

  // Product name for a UPC: inventory system, then the tracker's own records, then Shopify (the hobby-bee.com products)
  async lookupUpc(tx, { upc }, ctx) {
    upc = cleanUpc(upc);
    const name = upc ? await productName(tx, upc) : '';
    if (!name && upc && ctx.shopify && !ctx.shopify.configError) {
      ctx.after(async () => Object.assign({ upc }, await shopifyProductName(ctx.shopify, upc)));
    }
    return { upc, productName: name, source: name ? 'inventory' : '' };
  },

  // ---------- Admin ----------

  async addLocation(tx, { code, rack, rackName }, ctx) {
    requireUser(ctx);
    code = cleanText(code, 20).toUpperCase();
    rack = cleanText(rack || code, 20).toUpperCase();
    rackName = cleanText(rackName, 60);
    if (!/^[A-Z0-9][A-Z0-9-]*$/.test(code) || !/^[A-Z0-9][A-Z0-9-]*$/.test(rack)) {
      throw new UserError('Location codes may only use letters, digits and -.');
    }
    const existing = await tx.query('select * from trk.renfrew_locations where code = $1', [code]);
    if (existing.length && existing[0].active) throw new UserError('Location already exists: ' + code);
    const sortRows = await tx.query(
      'select coalesce(max(sort), 0) as s, count(*) as n from trk.renfrew_locations where rack = $1', [rack]
    );
    const fallback = await tx.query("select coalesce(max(sort), 0) + 10 as s from trk.renfrew_locations where code <> 'PENDING'");
    const sort = Number(sortRows[0].n) ? Number(sortRows[0].s) : Number(fallback[0].s);
    if (existing.length) await tx.query('update trk.renfrew_locations set active = true, rack = $2 where code = $1', [code, rack]);
    else await tx.query('insert into trk.renfrew_locations (code, rack, sort) values ($1, $2, $3::int)', [code, rack, sort]);
    // A new rack goes before Pending; its name defaults to the rack code
    await tx.query(
      `insert into trk.racks (rack, name, sort)
       values ($1, coalesce(nullif($2, ''), $1), (select coalesce(max(sort), 0) + 10 from trk.racks where rack <> 'PENDING'))
       on conflict (rack) do update set name = coalesce(nullif($2, ''), trk.racks.name)`,
      [rack, rackName]
    );
    return API.renfrewMap(tx);
  },

  async removeLocation(tx, { code }, ctx) {
    requireUser(ctx);
    code = cleanText(code, 20).toUpperCase();
    if (code === PENDING) throw new UserError('Pending cannot be removed.');
    const stock = await tx.query('select coalesce(sum(qty), 0) as n from trk.renfrew_stock where location_code = $1', [code]);
    if (Number(stock[0].n) > 0) throw new UserError('This location still has items. Move them first.');
    await tx.query('update trk.renfrew_locations set active = false where code = $1', [code]);
    return API.renfrewMap(tx);
  },

  async setPassword(tx, { key, value, adminPassword }, ctx) {
    requireUser(ctx);
    if (!PASSWORD_KEYS.includes(key)) throw new UserError('Invalid password type.');
    await verifyPassword(tx, ctx, await adminKeys(tx), adminPassword, 'manager');
    value = String(value || '');
    if (!value) {
      if (key !== 'pw_access') throw new UserError('Password cannot be blank.');
      await tx.query("delete from trk.settings where key = 'pw_access'");
      return { ok: true };
    }
    if (value.length < MIN_PASSWORD_LENGTH) throw new UserError(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
    await tx.query(
      `insert into trk.settings (key, value) values ($1, extensions.crypt($2::text, extensions.gen_salt('bf', 8)))
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [key, value]
    );
    accessCache.clear();
    return { ok: true };
  }
};
