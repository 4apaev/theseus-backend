-- every buy sums the waiting buys of its ship, under a lock.
-- few trades wait at one time, so this index stays small.
create index trades_pending_buys on trades (sid)
    where status = 'pending' and side = 'buy';
