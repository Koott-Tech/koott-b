-- A row from the old system does not get a value the old system never had (story 2.1).
--
-- Two columns are only in the new system and have a default. Postgres's own copy gives a column the
-- old row does not have its default, and nobody could tell that from a real value:
--
--   client_packages.purchased_at             now(): 131 old purchases would all have been bought in
--                                            the minute of the copy. copy.js fill-in puts the day the
--                                            purchase was made there (created_at)
--   monthly_finance_dashboard.refund_total   0: a closed month of the old system would say that
--                                            nothing was refunded. It stays empty, and koott-b then
--                                            works the month out (services/financeDashboard.js)
--
-- The copy writes with session_replication_role = 'replica'; nothing else here does, and only a
-- superuser or the copy can set it. So the default is as before for koott-b, and nothing for a
-- copied row, whenever it arrives.
--
-- scripts/production-upgrade/newColumns.js has an answer for every other new column.
-- Stock Postgres (AD-16). No row changes. Safe to re-run.

alter table public.client_packages
  alter column purchased_at set default case when current_setting('session_replication_role') = 'replica' then null else now() end;
alter table public.monthly_finance_dashboard
  alter column refund_total set default case when current_setting('session_replication_role') = 'replica' then null else 0 end;

notify pgrst, 'reload schema';
