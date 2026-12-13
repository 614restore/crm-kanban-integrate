-- People may only change a win-back draft's wording or skip it. The discount, offer date, recipient and
-- unsubscribe token are set by the bot and must not be editable from the app. (Applied.)
revoke insert, update, delete, truncate, references, trigger on public.winback_outreach from authenticated;
grant select on public.winback_outreach to authenticated;
grant update (subject, body, status) on public.winback_outreach to authenticated;
