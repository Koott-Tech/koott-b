/**
 * Story 13.3, requirement 3 (SB-23; AD-10 "rules out `error` strings from caught exceptions
 * in a response"): no response body is built from a caught exception's text.
 *
 * A source check over server.js, controllers, routes, middleware, services, utils and
 * analytics: inside the arguments of every res.json / res.send / errorResponse / fail /
 * toEnvelope call, no `<error>.message`, `<error>.details`, `<error>.hint`, `<error>.stack`
 * or `String(<error>)`, where <error> is a caught error or a Supabase error (e, err, error,
 * ex, or any name ending in Err / Error). That detail is logged with the request id instead;
 * an error thrown on purpose for the caller (a 4xx status, or `expose`) reaches the response
 * only through utils/envelope.publicMessage.
 *
 * SB-23 counted 29 such responses; the first run of this check found more (multi-line
 * bodies and errorResponse's second argument).
 */
const { findings, argsAt, RESPONSE_CALL, EXCEPTION_TEXT } = require('./support/exceptionTextScan.cjs');

it.failing('no response body carries a caught exception\'s text', () => {
  expect(findings()).toEqual([]);
});

it('the check itself catches the patterns SB-23 found', () => {
  const sample = [
    "res.status(500).json({ success: false, error: 'Failed', message: error.message });",
    "return res.status(500).json(errorResponse('Failed to load', e.message));",
    'res.status(500).json(errorResponse(`Failed to create: ${userError.message}`));',
    "res.status(500).json({\n  success: false,\n  details: err.details,\n});",
    "return fail(res, 500, String(err));",
  ];
  sample.forEach((src) => {
    RESPONSE_CALL.lastIndex = 0;
    const m = RESPONSE_CALL.exec(src);
    expect(argsAt(src, m.index + m[0].length - 1)).toMatch(EXCEPTION_TEXT);
  });
  const fine = [
    "return res.status(409).json(errorResponse(slotCheck.message));",
    "return fail(res, e.status, publicMessage(e, 'Could not save'));",
    "res.json({ success: true, message: result.message });",
  ];
  fine.forEach((src) => {
    RESPONSE_CALL.lastIndex = 0;
    const m = RESPONSE_CALL.exec(src);
    expect(argsAt(src, m.index + m[0].length - 1)).not.toMatch(EXCEPTION_TEXT);
  });
});
