/**
 * The client's oldest purchase with this therapist that still has a session to book, or null.
 * It asks what POST /api/clients/book-remaining-session asks: the therapist the package is for (for a
 * plan: the one it is bound to), a plan that has not ended, and a free place in the purchase.
 * A failed read throws.
 */
const { supabaseAdmin } = require('../config/supabase');
const { assertClientPackageHasAvailableSlot, purchaseHasRoom, comparePurchases } = require('../services/packageService');
const { isPlanPurchase } = require('../services/planPurchaseService');

const OVER = new Set(['cancelled', 'canceled', 'refunded']);
const must = (check) => { if (check.httpStatus === 500) throw new Error(check.message); return check.ok; };

async function purchaseWithSessionsLeft(clientId, psychologistId, now = Date.now()) {
  const { data, error } = await supabaseAdmin
    .from('client_packages')
    .select('*, package:packages(id, package_type, session_count, psychologist_id)')
    .eq('client_id', clientId);
  if (error) throw error;
  const theirs = (data || []).filter((p) => !OVER.has(String(p.status || '').toLowerCase())
    && (isPlanPurchase(p) ? p.psychologist_id : p.package?.psychologist_id) === psychologistId);
  for (const p of theirs.sort(comparePurchases)) {
    if (isPlanPurchase(p)) {
      if (Date.parse(p.expires_at) > now && must(await purchaseHasRoom(p))) return p;
    } else if (must(await assertClientPackageHasAvailableSlot(supabaseAdmin, clientId, p.package))
      && must(await purchaseHasRoom({ ...p, session_count: p.session_count ?? p.package.session_count }))) {
      return p;
    }
  }
  return null;
}

module.exports = { purchaseWithSessionsLeft };
