const { supabaseAdmin } = require('../config/supabase');
const { isPackageSessionLike } = require('../utils/sessionCommission');
const { loadSessionMoney } = require('./financeMoney');

/**
 * Commission Calculation Service
 * Automatically calculates commission and company revenue when sessions are completed
 */

/**
 * Calculate and record commission for a completed session: the share that a payout pays for a session
 * nobody recorded one for (services/financeMoney.js), so writing it down changes no amount.
 * @param {string} sessionId - Session ID
 * @param {Object} sessionData - Session data (optional, will fetch if not provided)
 * @returns {Promise<Object>} Commission calculation result
 */
async function calculateAndRecordCommission(sessionId, sessionData = null) {
  try {
    // Fetch session data if not provided
    let session = sessionData;
    if (!session) {
      const { data, error } = await supabaseAdmin
        .from('sessions')
        .select('id, status, price, payment_id, psychologist_id, session_type, session_count, package_id, package_group_id, package_session_number, client_id, created_at, scheduled_date, therapist_commission')
        .eq('id', sessionId)
        .single();

      if (error || !data) {
        throw new Error(`Session not found: ${sessionId}`);
      }
      session = data;
    }

    // Only calculate for completed sessions
    if (session.status !== 'completed') {
      console.log(`⏭️  Skipping commission calculation for session ${sessionId} - status: ${session.status}`);
      return null;
    }

    // Check if payment exists and is successful (for paid sessions)
    // Free sessions (price = 0) don't need payment check
    const sessionAmount = parseFloat(session.price) || 0;
    if (sessionAmount > 0 && session.payment_id) {
      const { data: payment, error: paymentError } = await supabaseAdmin
        .from('payments')
        .select('status')
        .eq('id', session.payment_id)
        .maybeSingle();
      if (paymentError) throw paymentError;

      if (!payment || payment.status !== 'success') {
        console.log(`⏭️  Skipping commission calculation for session ${sessionId} - payment not successful`);
        return null;
      }
    }

    const psychologistId = session.psychologist_id;

    // Check if commission already calculated. Use limit(1), NOT single(): single() throws
    // when 2+ rows already exist (data → null), which made the guard fall through and INSERT
    // yet another duplicate. limit(1) returns the existing row(s) so a re-run is a no-op.
    const { data: existingCommissionRows, error: existingError } = await supabaseAdmin
      .from('commission_history')
      .select('id')
      .eq('session_id', sessionId)
      .limit(1);
    // Not known whether it is there: never add a second one.
    if (existingError) throw existingError;

    if (existingCommissionRows && existingCommissionRows.length > 0) {
      console.log(`⏭️  Commission already calculated for session ${sessionId}`);
      return existingCommissionRows[0];
    }

    // A copy: loading marks a couple's session and fills in what only the plan says.
    const row = { ...session, id: sessionId };
    const money = await loadSessionMoney([row]);
    if (money.noRate(row)) {
      // Written down, ₹0 would stay when the rate is typed later.
      throw new Error(`Doctor commission not configured for session ${sessionId}.`);
    }
    const share = money.therapist(row);
    // More than the price of a single session (a couple's without a price, a higher amount typed by
    // staff) does not fit in a row, which pays at most the price. Without a row a payout pays it.
    if (share > sessionAmount && !isPackageSessionLike(row)) {
      console.log(`⏭️  No commission recorded for session ${sessionId} - the share is above its price`);
      return null;
    }
    // Below zero for a package's follow-up without a price: the therapist gets the share all the same.
    const commissionAmount = (Math.round(sessionAmount * 100) - Math.round(share * 100)) / 100;

    // Create commission history record
    const { data: commissionHistoryRecord, error: commissionError } = await supabaseAdmin
      .from('commission_history')
      .insert([{
        psychologist_id: psychologistId,
        session_id: sessionId,
        session_amount: sessionAmount,
        commission_amount: commissionAmount, // what COMPANY gets; doctor gets session_amount - commission_amount
        payment_status: 'pending',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      }])
      .select('id, psychologist_id, session_id, session_amount, commission_amount, payment_status, created_at, updated_at')
      .single();

    if (commissionError) {
      console.error('Error creating commission record:', commissionError);
      throw commissionError;
    }

    console.log(`✅ Commission recorded for session ${sessionId}: ₹${share.toFixed(2)} for the therapist, ₹${commissionAmount.toFixed(2)} for Koott`);

    return commissionHistoryRecord;

  } catch (error) {
    console.error('Error calculating commission:', error);
    throw error;
  }
}

/**
 * Recalculate commission for a session (if needed)
 * @param {string} sessionId - Session ID
 */
async function recalculateCommission(sessionId) {
  try {
    // Delete existing commission records, never one that was already paid out
    await require('../utils/settledSession').clearUnsettledCommission(sessionId);

    // Recalculate
    return await calculateAndRecordCommission(sessionId);
  } catch (error) {
    console.error('Error recalculating commission:', error);
    throw error;
  }
}

/**
 * Calculate commission for multiple sessions (batch processing)
 * @param {Array<string>} sessionIds - Array of session IDs
 */
async function calculateCommissionsBatch(sessionIds) {
  const results = [];
  for (const sessionId of sessionIds) {
    try {
      const result = await calculateAndRecordCommission(sessionId);
      results.push({ sessionId, success: true, data: result });
    } catch (error) {
      results.push({ sessionId, success: false, error: error.message });
    }
  }
  return results;
}

module.exports = {
  calculateAndRecordCommission,
  recalculateCommission,
  calculateCommissionsBatch
};
