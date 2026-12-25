const { supabaseAdmin } = require('../config/supabase');
const { markCoupleSessions, isCoupleSession: isCouple, isPackageSessionLike, coupleRateOf, coupleFollowupOf, resolveFirstSessionFlags, COUPLE } = require('../utils/sessionCommission');

/**
 * Commission Calculation Service
 * Automatically calculates commission and company revenue when sessions are completed
 */

/**
 * What coupleFollowupOf() has to know: is it the client's first session, and was it booked in the old
 * system. Undefined for one person's. One session of a couple plan is a couple's, although the site
 * orders it as "Individual Session", unless it was booked in the old system (as financeMoney.js).
 */
async function coupleHint(session) {
  if (!isCouple(session)) {
    if (!session.package_id) return undefined;
    const { data: plan, error } = await supabaseAdmin.from('packages').select('package_type').eq('id', session.package_id).maybeSingle();
    if (error) throw error;
    if (!/couple|cpl/i.test(String(plan?.package_type || ''))) return undefined;
  }
  const { handover, isOld } = require('../utils/oldSystem');
  const [flags, opening] = await Promise.all([resolveFirstSessionFlags(supabaseAdmin, [session]), handover()]);
  let madeAt = session.created_at;
  if (opening && !madeAt) {
    const { data, error } = await supabaseAdmin.from('sessions').select('created_at').eq('id', session.id).single();
    if (error) throw error;
    madeAt = data.created_at;
  }
  const fromOldSystem = isOld(madeAt, opening?.opened_at);
  if (!fromOldSystem) session[COUPLE] = true;
  return { isFirstSession: flags.isFirstSession(session), fromOldSystem };
}

/**
 * Calculate and record commission for a completed session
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
        .select('id, status, price, payment_id, psychologist_id, session_type, session_count, package_id, package_group_id, package_session_number, client_id, created_at, scheduled_date')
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

    // Determine session type
    const sessionTypeText = String(session.session_type || '').toLowerCase();
    const sessionCount = Math.max(1, parseInt(session.session_count, 10) || 1);
    // Get doctor's commission (fixed amount per session type) including first/follow-up fields
    const { data: commissionRows, error: commissionRecordError } = await supabaseAdmin
      .from('doctor_commissions')
      .select('commission_amount_individual, commission_amount_package, commission_percentage, commission_amounts, doctor_commission_first_session, doctor_commission_followup, doctor_commission_individual, doctor_commission_first_session_package, doctor_commission_followup_package, doctor_commission_packages')
      .eq('psychologist_id', psychologistId)
      .eq('is_active', true)
      .order('effective_from', { ascending: false })
      .limit(1);
    if (commissionRecordError) throw commissionRecordError;
    const commissionRecord = commissionRows?.[0] || null;

    const typedCouple = sessionTypeText.includes('couple') || sessionTypeText.includes('cpl');
    // An old Wix booking can be a couple's while its type does not say so (utils/sessionCommission).
    // A single one without a couple rate keeps the individual rate, as finance shows it.
    await markCoupleSessions(supabaseAdmin, [session]);
    const hint = isPackageSessionLike(session) ? undefined : await coupleHint(session);
    // One session of a couple plan from the old system pays one person's rates, as every page works out.
    // As a package it would get couple_followup, so nothing is written down and the pages go on.
    if (hint && !isCouple(session)) {
      console.log(`⏭️  No commission recorded for session ${sessionId} - a couple plan's session of the old system`);
      return null;
    }
    // A couple's single session: first or not, by the rule every finance page goes by.
    const singleCouple = isCouple(session) && !isPackageSessionLike(session);
    const coupleRate = singleCouple ? parseFloat(coupleRateOf(commissionRecord || {}, hint)) || 0 : 0;
    const hasCoupleRate = coupleRate > 0 || coupleFollowupOf(commissionRecord || {}, hint) !== null;
    // The website books it with the therapist's plan for one couple session, which is no package.
    const isPackageSession = !(singleCouple && hasCoupleRate) && (session.package_id || sessionCount > 1 || sessionTypeText.includes('package'));
    const isCoupleSession = typedCouple || (isCouple(session) && !!(isPackageSession || hasCoupleRate));
    const sessionType = isPackageSession ? 'package' : (isCoupleSession ? 'couple' : 'individual');
    const clientId = session.client_id;
    let packageType = 'package';
    let isInitialCommissionSession = false;

    // Get fixed commission amount based on session type
    let commissionAmount = 0;
    
    if (commissionRecord) {
      // Get package type if it's a package session
      if (sessionType === 'package' && session.package_id) {
        // Fetch package to get its type
        const { data: packageData, error: packageError } = await supabaseAdmin
          .from('packages')
          .select('package_type')
          .eq('id', session.package_id)
          .maybeSingle();
        if (packageError) throw packageError;
        
        if (packageData?.package_type && packageData.package_type !== 'package') {
          packageType = packageData.package_type;
        }
      }
      if (sessionType === 'package' && isCoupleSession) {
        packageType = `couple_package_${sessionCount}`;
      } else if (sessionType === 'package' && (!packageType || packageType === 'package')) {
        packageType = `package_${sessionCount}`;
      }

      // Use JSONB commission_amounts if available (company-facing fixed fallback amounts)
      if (commissionRecord.commission_amounts && typeof commissionRecord.commission_amounts === 'object') {
        const amt = commissionRecord.commission_amounts;
        if (sessionType === 'package') {
          commissionAmount =
            parseFloat(amt[packageType] ?? amt.package ?? 0);
        } else if (sessionType === 'couple') {
          commissionAmount = parseFloat(amt.couple ?? amt.couple_session ?? amt.individual ?? 0);
        } else {
          commissionAmount = parseFloat(amt.individual ?? 0);
        }
      } else if (sessionType === 'package') {
        if (commissionRecord.commission_amount_package !== null) {
          commissionAmount = parseFloat(commissionRecord.commission_amount_package) || 0;
        }
      } else if (
        commissionRecord.commission_amount_individual !== null &&
        commissionRecord.commission_amount_individual !== undefined
      ) {
        commissionAmount = parseFloat(commissionRecord.commission_amount_individual) || 0;
      } else if (commissionRecord.commission_percentage && parseFloat(commissionRecord.commission_percentage) > 0) {
        const commissionPercentage = parseFloat(commissionRecord.commission_percentage);
        commissionAmount = (sessionAmount * commissionPercentage) / 100;
      }
    }

    // Determine initial vs follow-up for commission selection.
    // For packages: check if the client had ANY prior paid session before this package was
    // booked. All sessions within the same package share the same first/followup designation.
    // For individuals: check if any prior paid session exists for this client.
    if (sessionType === 'package' && session.package_id && clientId) {
      // Find the earliest created_at across all sessions in this package
      const { data: packageSessions, error: packageSessionsError } = await supabaseAdmin
        .from('sessions')
        .select('id, created_at, scheduled_date')
        .eq('package_id', session.package_id)
        .eq('client_id', clientId);
      if (packageSessionsError) throw packageSessionsError;

      const ordered = (packageSessions || []).sort((a, b) => {
        const aDate = new Date(a.created_at || a.scheduled_date || 0).getTime();
        const bDate = new Date(b.created_at || b.scheduled_date || 0).getTime();
        return aDate - bDate;
      });

      const firstPackageCreatedAt = ordered[0]?.created_at || ordered[0]?.scheduled_date;

      // Look for any paid, non-assessment session from this client that pre-dates this package
      let priorQuery = supabaseAdmin
        .from('sessions')
        .select('id')
        .eq('client_id', clientId)
        .neq('session_type', 'free_assessment')
        .gt('price', 0)
        // Exclude sessions belonging to this same package
        .or(`package_id.is.null,package_id.neq.${session.package_id}`);

      if (firstPackageCreatedAt) {
        priorQuery = priorQuery.lt('created_at', firstPackageCreatedAt);
      }

      const { data: priorSessions, error: priorError } = await priorQuery.limit(1);
      if (priorError) throw priorError;
      isInitialCommissionSession = !priorSessions || priorSessions.length === 0;
    } else if (clientId) {
      const { data: priorSessions, error: priorError } = await supabaseAdmin
        .from('sessions')
        .select('id')
        .eq('client_id', clientId)
        .neq('id', sessionId)
        .neq('session_type', 'free_assessment')
        .gt('price', 0)
        .limit(1);
      if (priorError) throw priorError;

      isInitialCommissionSession = !priorSessions || priorSessions.length === 0;
    }

    // Apply initial vs follow-up session logic:
    let finalCommissionAmount = commissionAmount;

    if (sessionType === 'couple') {
      finalCommissionAmount = Math.max(0, sessionAmount - coupleRate);
    } else if (sessionType === 'individual') {
      if (isInitialCommissionSession) {
        if (
          commissionRecord?.doctor_commission_first_session !== null &&
          commissionRecord?.doctor_commission_first_session !== undefined
        ) {
          const doctorCommissionFirst = parseFloat(commissionRecord.doctor_commission_first_session) || 0;
          finalCommissionAmount = Math.max(0, sessionAmount - doctorCommissionFirst);
        } else {
          finalCommissionAmount = commissionAmount;
        }
      } else if (
        commissionRecord?.doctor_commission_followup !== null &&
        commissionRecord?.doctor_commission_followup !== undefined
      ) {
        const doctorCommissionFollowup = parseFloat(commissionRecord.doctor_commission_followup) || 0;
        finalCommissionAmount = Math.max(0, sessionAmount - doctorCommissionFollowup);
      } else {
        finalCommissionAmount = commissionAmount;
      }
    } else if (sessionType === 'package') {
      const doctorCommissionPackages = commissionRecord?.doctor_commission_packages || {};
      let totalDoctorPackageCommission = null;
      
      if (isInitialCommissionSession) {
        const packageFirstSessionKey = `${packageType}_first_session`;
        const fallbackPackageFirstSessionKey = `package_${sessionCount}_first_session`;
        if (doctorCommissionPackages[packageFirstSessionKey] !== null && doctorCommissionPackages[packageFirstSessionKey] !== undefined) {
          totalDoctorPackageCommission = parseFloat(doctorCommissionPackages[packageFirstSessionKey]) || 0;
        } else if (doctorCommissionPackages[fallbackPackageFirstSessionKey] !== null && doctorCommissionPackages[fallbackPackageFirstSessionKey] !== undefined) {
          totalDoctorPackageCommission = parseFloat(doctorCommissionPackages[fallbackPackageFirstSessionKey]) || 0;
        } else if (commissionRecord?.doctor_commission_first_session_package !== null && commissionRecord?.doctor_commission_first_session_package !== undefined) {
          totalDoctorPackageCommission = parseFloat(commissionRecord.doctor_commission_first_session_package) || 0;
        }
      } else {
        const packageFollowupKey = `${packageType}_followup`;
        const fallbackPackageFollowupKey = `package_${sessionCount}_followup`;
        if (doctorCommissionPackages[packageFollowupKey] !== null && doctorCommissionPackages[packageFollowupKey] !== undefined) {
          totalDoctorPackageCommission = parseFloat(doctorCommissionPackages[packageFollowupKey]) || 0;
        } else if (doctorCommissionPackages[fallbackPackageFollowupKey] !== null && doctorCommissionPackages[fallbackPackageFollowupKey] !== undefined) {
          totalDoctorPackageCommission = parseFloat(doctorCommissionPackages[fallbackPackageFollowupKey]) || 0;
        } else if (commissionRecord?.doctor_commission_followup_package !== null && commissionRecord?.doctor_commission_followup_package !== undefined) {
          totalDoctorPackageCommission = parseFloat(commissionRecord.doctor_commission_followup_package) || 0;
        }
      }
      
      if (totalDoctorPackageCommission === null) {
        throw new Error(`Doctor commission not configured for ${isInitialCommissionSession ? 'initial' : 'follow-up'} package type: ${packageType}.`);
      }
      
      // Split the doctor's commission evenly across all sessions in the package, in whole paise:
      // the first sessions take the odd ones, so the parts add up to the amount.
      const totalPaise = Math.round(totalDoctorPackageCommission * 100);
      const position = Math.min(sessionCount, parseInt(session.package_session_number, 10) || sessionCount);
      const splitDoctorCommission = (Math.floor(totalPaise / sessionCount) + (position <= totalPaise % sessionCount ? 1 : 0)) / 100;
      
      // Company commission is whatever remains of the sessionAmount
      finalCommissionAmount = (Math.round(sessionAmount * 100) - Math.round(splitDoctorCommission * 100)) / 100;
    } else {
      // safe fallback
      finalCommissionAmount = Math.max(0, commissionAmount);
    }

    // Commission calculation (Fixed Amount System):
    // finalCommissionAmount = what COMPANY gets as commission
    // doctorWalletAmount = what DOCTOR gets
    let doctorWalletAmount;
    let companyCommission = finalCommissionAmount;
    
    if (sessionType === 'package') {
      // For packages, the doctor gets the split amount regardless of sessionAmount (even if it's 0)
      doctorWalletAmount = sessionAmount - finalCommissionAmount;
    } else {
      doctorWalletAmount = Math.max(0, sessionAmount - finalCommissionAmount);
    }

    // Net company revenue equals company commission (no GST deduction)
    const netCompanyRevenue = companyCommission;

    // Create commission history record
    // commission_amount = final commission amount (first session = 1x, follow-up = 2x) = what COMPANY gets
    // company_revenue = commission_amount (what company receives as commission)
    // Note: doctor_wallet = session_amount - commission_amount (calculated, not stored)
    const { data: commissionHistoryRecord, error: commissionError } = await supabaseAdmin
      .from('commission_history')
      .insert([{
        psychologist_id: psychologistId,
        session_id: sessionId,
        session_amount: sessionAmount,
        commission_amount: finalCommissionAmount, // what COMPANY gets; doctor gets session_amount - commission_amount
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

    console.log(`✅ Commission calculated for session ${sessionId}:`);
    console.log(`   Session type: ${sessionType}`);
    console.log(`   Session order: ${isInitialCommissionSession ? 'Initial Session' : 'Follow-up Session'}`);
    console.log(`   Session amount: ₹${sessionAmount.toFixed(2)}`);
    console.log(`   Base commission: ₹${commissionAmount.toFixed(2)}`);
    if (sessionType === 'individual') {
      if (isInitialCommissionSession && commissionRecord?.doctor_commission_first_session !== null && commissionRecord?.doctor_commission_first_session !== undefined) {
        console.log(`   Using first session doctor commission (individual): ₹${parseFloat(commissionRecord.doctor_commission_first_session).toFixed(2)}`);
      } else if (!isInitialCommissionSession && commissionRecord?.doctor_commission_followup !== null && commissionRecord?.doctor_commission_followup !== undefined) {
        console.log(`   Using follow-up doctor commission (individual): ₹${parseFloat(commissionRecord.doctor_commission_followup).toFixed(2)}`);
      }
    } else {
      if (isInitialCommissionSession && commissionRecord?.doctor_commission_first_session_package !== null && commissionRecord?.doctor_commission_first_session_package !== undefined) {
        console.log(`   Using first session doctor commission (package): ₹${parseFloat(commissionRecord.doctor_commission_first_session_package).toFixed(2)}`);
      } else if (!isInitialCommissionSession && commissionRecord?.doctor_commission_followup_package !== null && commissionRecord?.doctor_commission_followup_package !== undefined) {
        console.log(`   Using follow-up doctor commission (package): ₹${parseFloat(commissionRecord.doctor_commission_followup_package).toFixed(2)}`);
      }
    }
    console.log(`   Final company commission: ₹${finalCommissionAmount.toFixed(2)}`);
    console.log(`   Doctor wallet: ₹${doctorWalletAmount.toFixed(2)}`);
    console.log(`   Net company revenue: ₹${netCompanyRevenue.toFixed(2)}`);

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
