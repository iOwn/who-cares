/**
 * Masks an email address for logs (issue #213): first character of the local
 * part plus the domain, `a***@example.com` — enough for the operator to spot a
 * typo or an alias, without writing a full address into Vercel's logs.
 *
 * The input is whatever a stranger typed into the sign-in form, so anything
 * that is not shaped like an address collapses to a bare `***` rather than
 * being echoed or throwing.
 */
export function maskEmail(email: string): string {
  const match = /^([^\s@])[^\s@]*@([^\s@]+)$/u.exec(email.trim());
  return match ? `${match[1]}***@${match[2]}` : "***";
}
