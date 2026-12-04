/** Compare two observations of one account, never the identities of two rows. */
export function accountIdentityMatches(recorded, observed, sameAccount) {
    return (recorded === observed ||
        (recorded !== undefined &&
            observed !== undefined &&
            sameAccount?.(recorded, observed) === true));
}
