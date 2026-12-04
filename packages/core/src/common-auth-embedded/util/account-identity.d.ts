export type SameAccount = (recorded: string, observed: string) => boolean;
/** Compare two observations of one account, never the identities of two rows. */
export declare function accountIdentityMatches(recorded: string | undefined, observed: string | undefined, sameAccount?: SameAccount): boolean;
