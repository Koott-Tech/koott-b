/**
 * The client record of a login, whatever role the login has now. Asked before a login is deleted:
 * clients.user_id cascades, so the record would go with the login while its sessions and payments
 * stay behind with no client.
 */
const { fail } = require('./envelope');

/**
 * { ids, othersRecord }: the clients rows of this user. The old system gave the record the user's
 * own id, perhaps with no user_id; `othersRecord` says such a row exists but is another user's.
 * Throws when they could not be read: that is not "no record".
 */
async function clientRecordsOf(db, userId) {
  const must = ({ data, error }) => {
    if (error) throw new Error(`Failed to read the client record, nothing was deleted: ${error.message}`);
    return data;
  };
  const own = must(await db.from('clients').select('id').eq('user_id', userId).limit(2)) || [];
  if (own.length) return { ids: own.map((c) => c.id), othersRecord: false };
  const sameId = must(await db.from('clients').select('id, user_id').eq('id', userId).maybeSingle());
  const othersRecord = Boolean(sameId?.user_id && sameId.user_id !== userId);
  return { ids: sameId && !othersRecord ? [sameId.id] : [], othersRecord };
}

/** Someone with a staff role and money records as a client: a person decides, not this request. */
const refuseClientRecord = (res) => fail(res, 409,
  'Nothing was deleted. This person has a staff role and also a client record, which may hold sessions and payments. Decide what happens to those first.',
  'HAS_CLIENT_RECORD');

module.exports = { clientRecordsOf, refuseClientRecord };
