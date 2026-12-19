-- Cellar Ledger: run once after schema.sql. Lets signed-in users reach their own data.
grant select, insert, update, delete on public.items to authenticated;
grant select on public.usage to authenticated;
grant execute on function public.is_invited(), public.claim_call(), public.record_usage(bigint, bigint, int) to authenticated;
select 'Cellar Ledger permissions are set' as result;
