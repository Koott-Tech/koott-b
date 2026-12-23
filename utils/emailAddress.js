/**
 * The one check of an email address (story 5.9, criterion 1). Every form, screen and job asks
 * here; __tests__/emailCheckOnePlace.test.js fails on a pattern of its own anywhere else.
 *
 * The length is looked at first. The pattern this replaces, /^[^\s@]+@[^\s@]+\.[^\s@]+$/, takes
 * four times as long for twice the text, and Node answers nobody else meanwhile: 40,000
 * characters held the API for 2.6 seconds.
 */
const { body } = require('express-validator');

/** The longest address koott-b takes: 64 before the @, 255 after it. */
const EMAIL_MAX = 320;

const withinEmailMax = (email) => typeof email === 'string' && email.length <= EMAIL_MAX;

/**
 * An email address by shape: one @, something before it, and a dot inside the part after it, with
 * no white space. Same answers as the pattern above, in time that grows with the length only.
 */
const isValidEmail = (email, maxLength = EMAIL_MAX) => {
  if (typeof email !== 'string' || email.length > maxLength || !/^[^\s@]+@[^\s@]+$/.test(email)) return false;
  const domain = email.slice(email.indexOf('@') + 1);
  const dot = domain.indexOf('.', 1);
  return dot > 0 && dot < domain.length - 1;
};

/**
 * The stricter check of the sign-in, sign-up and email-code routes (express-validator's isEmail,
 * unchanged), length first. A value that is not a text goes on to isEmail as before.
 */
const emailField = (name, message) => body(name)
  .custom((value) => typeof value !== 'string' || withinEmailMax(value)).withMessage(message).bail()
  .isEmail().withMessage(message);

module.exports = { EMAIL_MAX, withinEmailMax, isValidEmail, emailField };
