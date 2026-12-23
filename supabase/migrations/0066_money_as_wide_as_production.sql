-- Money columns as wide as production's (story 2.4).
--
-- Production's rows are copied into this database, and what the new system writes is copied back.
-- Postgres rounds an amount that has more decimals than its column, without an error: 833.335 in
-- a numeric(10,2) column becomes 833.34. So each amount both sides have gets exactly production's
-- type: no limit where production has none, otherwise production's digits.
--
-- Only wider, so no amount already stored changes, no table is rewritten, and screens that round
-- go on rounding. Safe to run again: the types are then what they already are.

alter table public.assessment_sessions alter column amount type numeric;

alter table public.commission_history
  alter column commission_amount type numeric,
  alter column session_amount type numeric(12,2);

alter table public.doctor_commissions
  alter column commission_percentage type numeric(10,2),
  alter column commission_amount_individual type numeric(12,2),
  alter column commission_amount_package type numeric(12,2),
  alter column doctor_commission_individual type numeric(12,2),
  alter column doctor_commission_first_session type numeric(12,2),
  alter column doctor_commission_followup type numeric(12,2),
  alter column doctor_commission_first_session_package type numeric(12,2),
  alter column doctor_commission_followup_package type numeric(12,2);

alter table public.expenses
  alter column amount type numeric(12,2),
  alter column total_amount type numeric(12,2);

alter table public.income_entries alter column amount type numeric(12,2);

alter table public.monthly_finance_dashboard
  alter column total_revenue type numeric(14,2),
  alter column total_company_commission type numeric(14,2),
  alter column total_doctor_wallet type numeric(14,2),
  alter column pending_payout type numeric(14,2),
  alter column payout_received type numeric(14,2),
  alter column total_expenses type numeric(14,2),
  alter column net_profit type numeric(14,2);

alter table public.packages alter column price type numeric;
alter table public.payments alter column amount type numeric;

alter table public.payouts
  alter column total_commission type numeric(12,2),
  alter column tds_amount type numeric(12,2),
  alter column net_payout type numeric(12,2);

alter table public.sessions
  alter column price type numeric,
  alter column amount type numeric,
  alter column therapist_commission type numeric;

notify pgrst, 'reload schema';
