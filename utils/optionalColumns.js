/**
 * A select that names columns a later migration adds, and still answers on a database
 * before it (story 6.4; the same idea as 3.13's selectTolerant for therapists).
 *
 *   const { data, error } = await selectOptional(
 *     (columns) => supabaseAdmin.from('blogs').select(columns).eq('status', 'published'),
 *     ['id', 'slug', 'title'],          // always there
 *     ['is_editors_pick'],              // added by 0050
 *     '0050',
 *   );
 *
 * build(columns) builds and runs the query fresh each time (a builder that has run cannot be
 * re-run). When the first try fails with an unknown column (42703), it is run once more
 * without the optional columns, with one warning naming the migration; rows then simply lack
 * those keys, and the caller answers its default for them.
 */
const logger = require('./logger');
const { saysInOrder } = require('./linearText');

const isUnknownColumn = (error) =>
  !!error && (error.code === '42703' || saysInOrder(error.message, 'column ', ' does not exist'));

async function selectOptional(build, columns, optional = [], migration = '') {
  const first = await build([...columns, ...optional].join(', '));
  if (!optional.length || !isUnknownColumn(first && first.error)) return first;
  logger.warn({ event: 'db.optional-columns-missing', columns: optional, migration },
    `A column added by migration ${migration} is missing here; answering without it`);
  return build(columns.join(', '));
}

module.exports = { selectOptional, isUnknownColumn };
