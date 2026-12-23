-- Read only (story 5.10; for the guide of the switch): how many therapists are tied to a login of
-- another role (psychologists.user_id), and how many of those have another email there. Staff may
-- change such a therapist's password or email only when they may change that login too, and a reset
-- by email leaves the login with the other email alone. Counts and roles, no names.
select u.role,
       count(*)::int as therapists,
       (count(*) filter (where lower(btrim(coalesce(u.email, ''))) <> lower(btrim(coalesce(p.email, '')))))::int as with_another_email
  from public.psychologists p
  join public.users u on u.id = p.user_id
 where u.role is distinct from 'psychologist'
 group by u.role
 order by u.role;
