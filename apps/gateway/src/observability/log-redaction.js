export const LOG_MASK = '[已遮盖]';

export function sensitiveLogField(name) {
  const field = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return /authorization|apikey|accesstoken|refreshtoken|subscriptiontoken|securitytoken|sessionid|password|credential|clientsecret|setcookie|signature/.test(field)
    || /^(?:key|secret|token|cookie|session|privatekey)$/.test(field);
}

export function secretLogForms(secrets) {
  const forms = new Set();
  for (const secret of secrets) {
    if (typeof secret !== 'string' || !secret) continue;
    forms.add(secret);
    forms.add(encodeURIComponent(secret.toWellFormed()));
    forms.add(JSON.stringify(secret).slice(1, -1));
  }
  return [...forms].sort((a, b) => b.length - a.length);
}

export function redactLogSecrets(text, forms) {
  for (const value of forms) text = text.replaceAll(value, LOG_MASK);
  return text.replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, '$1 ' + LOG_MASK);
}
