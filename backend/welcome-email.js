const nodemailer = require('nodemailer');

let transport;

async function sendWelcomeEmail(user, temporaryPassword) {
  const requiredSettings = ['SMTP_HOST', 'SMTP_PORT', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM'];
  const missingSettings = requiredSettings.filter((key) => !process.env[key]?.trim());
  if (missingSettings.length) {
    throw Object.assign(new Error('Welcome email configuration is incomplete.'), {
      code: 'SMTP_CONFIG_MISSING', missingSettings
    });
  }
  const { SMTP_HOST, SMTP_PORT, SMTP_SECURE, SMTP_USER, SMTP_PASS, SMTP_FROM, APP_LOGIN_URL } = process.env;
  const loginUrl = new URL(APP_LOGIN_URL?.trim() || 'https://planifikomeatlas.com/');
  if (!['https:', 'http:'].includes(loginUrl.protocol)) {
    throw Object.assign(new Error('Invalid login URL.'), { code: 'SMTP_LOGIN_URL_INVALID' });
  }

  transport ||= nodemailer.createTransport({
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    secure: SMTP_SECURE === 'true',
    requireTLS: SMTP_SECURE !== 'true',
    auth: { user: SMTP_USER, pass: SMTP_PASS },
    connectionTimeout: 10000,
    greetingTimeout: 10000,
    socketTimeout: 15000
  });
  await transport.sendMail({
    from: SMTP_FROM,
    to: user.email,
    subject: 'Mirë se vini në PlanifikoMeAtlas',
    text: [
      `Përshëndetje ${user.name},`,
      '',
      'Llogaria juaj në PlanifikoMeAtlas është gati.',
      `Hyni në aplikacion: ${loginUrl.href}`,
      `Username: ${user.username}`,
      `Email: ${user.email}`,
      `Fjalëkalimi i përkohshëm: ${temporaryPassword}`,
      '',
      'Për më shumë siguri, pasi të hyni në llogarinë tuaj, shkoni te Cilësimet → Ndrysho fjalëkalimin dhe vendosni një fjalëkalim të ri.'
    ].join('\n')
  });
}

module.exports = { sendWelcomeEmail };
