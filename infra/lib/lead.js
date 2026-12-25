/**
 * The small program inside CloudFront that leads koott.in to www.koott.in, and so on, in one step and
 * with the same path and query (story 9.1, criterion 5). CloudFront hands both over as they were typed,
 * still encoded, so they go out as they came in.
 */
/* global LEADS */
function handler(event) {
  var request = event.request;
  var host = request.headers.host ? request.headers.host.value.toLowerCase() : '';
  var to = Object.prototype.hasOwnProperty.call(LEADS, host) ? LEADS[host] : '';
  if (!to) return { statusCode: 404, statusDescription: 'Not Found' };
  var query = [];
  Object.keys(request.querystring).forEach(function (name) {
    var q = request.querystring[name];
    (q.multiValue || [q]).forEach(function (one) { query.push(one.value === '' ? name : name + '=' + one.value); });
  });
  return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: 'https://' + to + request.uri + (query.length ? '?' + query.join('&') : '') } } };
}

const leadCode = (leads) => `var LEADS = ${JSON.stringify(leads)};\n${handler.toString()}\n`;
module.exports = { leadCode };
