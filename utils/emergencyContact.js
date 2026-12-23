/**
 * The emergency contact of a booking (story 5.3, criterion 2). Staff type it for the therapist, and
 * it goes into the calendar event. Never into a log, and never to finance.
 *
 *   readEmergencyContact(body)          { value } or { error } (a sentence for staff)
 *   emergencyContactFor(session, client)   what the calendar event says: the booking's own, or for a
 *                                       website booking the one the client gave
 */
const MAX = 40;

function readEmergencyContact(body) {
  const raw = body?.emergency_contact;
  if (raw === undefined || raw === null) return { value: null };
  if (typeof raw !== 'string' && typeof raw !== 'number') return { error: 'The emergency contact must be text.' };
  const value = String(raw).trim();
  if (value.length > MAX) return { error: `The emergency contact can have ${MAX} characters at most.` };
  return { value: value || null };
}

const emergencyContactFor = (session, client) => session?.emergency_contact
  || (session?.booked_by === 'website' ? client?.emergency_contact : null) || null;

/** A staff answer that finance gets too, without it. */
const withoutEmergencyContact = (session) => {
  if (!session || typeof session !== 'object') return session;
  const { emergency_contact: _own, ...rest } = session;
  if (rest.client && typeof rest.client === 'object' && 'emergency_contact' in rest.client) {
    const { emergency_contact: _clients, ...client } = rest.client;
    rest.client = client;
  }
  return rest;
};

module.exports = { MAX, readEmergencyContact, emergencyContactFor, withoutEmergencyContact };
