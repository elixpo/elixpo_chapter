/**
 * Whether tokens may be issued for a user.
 *
 * - Disabled accounts get nothing.
 * - Third-party OAuth clients only get tokens for verified email addresses.
 *   Otherwise anyone can register an address they don't own (e.g. an
 *   organisation mailbox) and present it to other apps as theirs.
 *
 * The first-party web session (`FIRST_PARTY_CLIENT_ID`) is allowed while
 * unverified so a new user can reach the verification step.
 */
export const FIRST_PARTY_CLIENT_ID = "elixpo-web-ui";

type TokenUser = {
    is_active?: number | null;
    email_verified?: number | null;
} | null;

export function tokenIneligibility(
    user: TokenUser,
    clientId: string | null | undefined,
): string | null {
    if (!user) return "User not found";
    if (user.is_active !== undefined && Number(user.is_active) !== 1) {
        return "This account has been disabled";
    }
    if (
        clientId !== FIRST_PARTY_CLIENT_ID &&
        Number(user.email_verified) !== 1
    ) {
        return "The account's email address has not been verified";
    }
    return null;
}
