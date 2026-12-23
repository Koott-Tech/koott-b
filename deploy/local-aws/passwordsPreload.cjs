/**
 * Preloaded into koott-b by passwordsFlow.js, and nowhere else: emails go to a file (PROOF_MAIL)
 * instead of a mail server, and a password costs PROOF_COST, where time is not what is checked.
 */
const fs = require('fs');
const { isMainThread } = require('worker_threads'); // a password thread only works on what it is given

if (isMainThread && process.env.PROOF_COST) require('../../utils/passwordCost').PASSWORD_COST = Number(process.env.PROOF_COST);
if (isMainThread && process.env.PROOF_MAIL) {
  require('../../utils/emailService').sendEmail = async (mail) => {
    fs.appendFileSync(process.env.PROOF_MAIL, `${JSON.stringify({ to: mail.to, subject: mail.subject, text: mail.text || '', html: mail.html })}\n`);
    return true;
  };
}
