-- The invite link a miner opened when starting a session, so an inviter can list the people they invited.
-- Client-supplied and only an index: the API lists a wallet only when the distributor's inviterOf(wallet) agrees.
-- Apply after 20261124_v4_duplicate_cast_text.sql.
begin;
alter table public.v4_mining_sessions add column if not exists inviter_wallet text check (inviter_wallet ~ '^0x[0-9a-f]{40}$');
create index if not exists v4_mining_sessions_inviter on public.v4_mining_sessions (chain_id, distributor, inviter_wallet)
  where inviter_wallet is not null;
commit;
