import type {
    AcrValue,
    AuthenticationContext,
    AuthenticationContextRequirement
} from '@kinde/js-utils';

export type {
    AcrValue,
    AuthenticationContext,
    AuthenticationContextRequirement
};

/**
 * What a step-up asks Kinde for. At least one of `acr` and `maxAge` is required.
 */
export type StepUpOptions = {
    /** Authentication context to request: `mfa`, or `phr` (phishing-resistant, which also meets `mfa`). */
    acr?: AcrValue;
    /**
     * Maximum age of the user's authentication, in seconds. `0` asks the user
     * to authenticate again now.
     */
    maxAge?: number;
    /** Defaults to the organization in the current access token. */
    orgCode?: string;
    loginHint?: string;
    lang?: string;
    /** Defaults to the audience the SDK was configured with. */
    audience?: string | string[];
};
