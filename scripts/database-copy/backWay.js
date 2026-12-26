/**
 * Who carries the rows of the return feed from the new database to the old one: chosen here and nowhere else.
 *
 * For databases on this Mac: backFeed.js, Postgres's own copy. Between hosted databases there is none yet: the new
 * one lets nobody in from outside, so a sender of our own goes out from inside its network (story 10.1). It
 * becomes a second file with the same answers, returned here for hosted databases. Then back.js needs no change,
 * and its commands, notes and exit codes stay.
 *
 * What a transport exports; ctx is { old, fresh, env, Client, out }, with both databases connected:
 *
 *   needs            the settings it needs beside the two addresses
 *   called           what it leaves standing until remove(), in words
 *   state(ctx)       null when it was never begun or was removed; else { on, errors }: whether it is switched
 *                    on, and a number that grows each time the old side refuses a change
 *   begin(ctx)       begins at the slot's first change and stays on; throws a Say when it cannot
 *   hold(ctx)        switches it off; soon after, nobody reads the slot
 *   goOn(ctx)        on again, from the last change the old side has
 *   pass(ctx, lsn)   the transaction that ends at this position of the new side is passed over, no other
 *   remove(ctx)      takes away everything it set up, and leaves the rows
 *
 * While it is on it reads the slot koott_back (then the slot is `active`: copy.js open and back.js look at that)
 * with origin 'none', and confirms a position to it only when the old side has everything up to there: ARRIVED
 * comes from that. For each change it writes what backRules.goes() answers; one transaction for one, in their
 * order; links and triggers of the old side not set off; each marked with an origin of its own (in Postgres
 * pg_replication_origin), so that the first copy leaves them out when it resumes. changes.js, readTransactions, reads
 * the slot's messages, and backSides.js, bring, shows how a row is written by the rules.
 */
const { hosted } = require('./sides');

/** The transport for these databases, or null when there is none for them. */
const transportFor = (env, names) => (hosted(env, names).length ? null : require('./backFeed'));

module.exports = { transportFor };
