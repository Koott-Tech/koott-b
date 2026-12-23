/**
 * psychologists.area_of_expertise is a list in koott-b. While the old system can still read the
 * new database's rows, the column is text there, as the old system stores it: Anxiety, Grief
 * (migration 0067, story 2.4). config/supabase.js passes every answer of the database API through
 * here, so the code goes on reading a list. Where the column is a list nothing changes.
 *
 * The text is split at commas, as utils/validation.js does with what staff type; an empty value
 * stays null. Saving needs nothing here: a trigger of 0067 stores the list as that text.
 */
const FIELD = '"area_of_expertise":';
const TEXT_FIELD = /"area_of_expertise":\s*("(?:[^"\\]|\\.)*")/g;

const asList = (text) => text.split(',').map((t) => t.trim()).filter(Boolean);

/** The list, from a list or from that text. */
const expertiseList = (value) => (Array.isArray(value) ? value : asList(String(value || '')));

/** A JSON answer with that text replaced by its list. */
const withLists = (json) => (json.includes(FIELD)
  ? json.replace(TEXT_FIELD, (all, value) => `${FIELD}${JSON.stringify(asList(JSON.parse(value)))}`)
  : json);

/** The same response, read through withLists(). supabase-js reads a table's answer with text(). */
function readExpertiseAsList(response) {
  const text = response.text.bind(response);
  response.text = async () => withLists(await text());
  return response;
}

/** Does the therapist have every one of these? In code, because the column is a list or text. */
const hasExpertise = (therapist, values) => {
  const own = Array.isArray(therapist?.area_of_expertise) ? therapist.area_of_expertise : [];
  return values.every((v) => own.includes(v));
};

module.exports = { expertiseList, withLists, readExpertiseAsList, hasExpertise };
