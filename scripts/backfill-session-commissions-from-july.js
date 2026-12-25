#!/usr/bin/env node
/**
 * Retired (story 5.8). It was made to write therapists' shares for sessions from July 2026 on, for the old
 * system. It had rules of its own for the amounts, other than what a payout pays, and also changed and
 * deleted rows that were recorded already. The file stays only to say so. Instead:
 * scripts/backfill-package-commissions.js, which records what a payout pays.
 */
console.error('Refusing: this script is retired. Its amounts are not what a payout pays. Use scripts/backfill-package-commissions.js (first with --dry-run).');
process.exitCode = 1;
