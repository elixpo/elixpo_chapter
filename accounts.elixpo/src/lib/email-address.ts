/**
 * Email address handling shared by every auth entry point.
 *
 * Addresses are compared case-insensitively: mailbox providers treat
 * "AyushBhatt633@gmail.com" and "ayushbhatt633@gmail.com" as one inbox, and
 * a case-sensitive lookup let an attacker register look-alike accounts next
 * to a real one (Dec 2026 incident).
 */
export function normalizeEmail(email: unknown): string {
    return String(email ?? "")
        .trim()
        .toLowerCase();
}

// Throwaway-inbox providers. A "verified" address on one of these proves only
// that someone can read a public inbox, so they can't be used to sign up.
const DISPOSABLE_EMAIL_DOMAINS = new Set([
    "10minutemail.com",
    "20minutemail.com",
    "33mail.com",
    "dispostable.com",
    "dropmail.me",
    "emailondeck.com",
    "euploading.com",
    "fakeinbox.com",
    "getairmail.com",
    "getnada.com",
    "guerrillamail.com",
    "guerrillamail.net",
    "guerrillamail.org",
    "guerrillamailblock.com",
    "inboxbear.com",
    "maildrop.cc",
    "mailinator.com",
    "mailnesia.com",
    "mailpoof.com",
    "mintemail.com",
    "mohmal.com",
    "moakt.com",
    "mytemp.email",
    "sharklasers.com",
    "spamgourmet.com",
    "temp-mail.io",
    "temp-mail.org",
    "tempail.com",
    "tempmail.com",
    "tempmail.dev",
    "tempmail.net",
    "tempmailo.com",
    "tempr.email",
    "throwawaymail.com",
    "trashmail.com",
    "yopmail.com",
    "yopmail.net",
]);

export function isDisposableEmail(email: string): boolean {
    const domain = normalizeEmail(email).split("@").pop() || "";
    for (const blocked of DISPOSABLE_EMAIL_DOMAINS) {
        if (domain === blocked || domain.endsWith(`.${blocked}`)) return true;
    }
    return false;
}
