/**
 * A stand-in for AWS's WhatsApp library (@aws-sdk/client-socialmessaging) that keeps what it gets.
 *
 *   jest.mock('@aws-sdk/client-socialmessaging', () => require('./support/whatsappAws.cjs').library);
 *   aws.sent                       [{ originationPhoneNumberId, metaApiVersion, message (parsed) }]
 *   aws.settings                   what each client was made with
 *   aws.answer = async () => { throw awsError(400) }
 */
const aws = { sent: [], settings: [] };
const yes = async () => ({ $metadata: { httpStatusCode: 200 }, messageId: `0e2e0701-0000-4000-8000-${String(aws.sent.length).padStart(12, '0')}` });
aws.reset = () => { aws.sent.length = 0; aws.answer = yes; };
aws.reset();
aws.awsError = (status, name = 'ValidationException') => Object.assign(new Error('Meera Test +919000000001'), { name, $metadata: { httpStatusCode: status } });
aws.library = {
  SendWhatsAppMessageCommand: class { constructor(input) { this.input = input; } },
  SocialMessagingClient: class {
    constructor(settings) { aws.settings.push(settings); }

    async send(command, options) {
      const { message, ...rest } = command.input;
      aws.sent.push({ ...rest, message: JSON.parse(Buffer.from(message).toString('utf8')) });
      return aws.answer(options);
    }
  },
};
module.exports = aws;
