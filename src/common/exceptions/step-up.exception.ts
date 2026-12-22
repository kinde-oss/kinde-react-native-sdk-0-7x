/**
 * Why a step-up was rejected, when it was not one of the js-utils errors
 * (`UnmetAuthenticationRequirementsError`, `LoginRequiredError`).
 *
 * - `invalid_options`: `acr` or `maxAge` was missing or not valid.
 * - `no_session`: there is no signed-in user to step up.
 * - `step_up_in_progress`: another step-up has not finished yet.
 * - `step_up_not_supported`: discovery does not advertise `acr_values_supported`.
 * - `discovery_failed`: `/.well-known/openid-configuration` could not be read.
 * - `app_auth_unavailable`: the `react-native-app-auth` native module is not linked.
 * - `authorization_failed`: the authorization request failed. `nativeCode` and
 *   `errorDescription` hold what `react-native-app-auth` reported.
 * - `token_exchange_failed`: the token endpoint failed, timed out or answered with an error.
 * - `token_validation_failed`: the new tokens did not match the request or the current user.
 * - `session_changed`: the user signed out or switched accounts during the step-up.
 * - `token_persistence_failed`: the new tokens could not be saved.
 */
export type StepUpErrorCode =
    | 'invalid_options'
    | 'no_session'
    | 'step_up_in_progress'
    | 'step_up_not_supported'
    | 'discovery_failed'
    | 'app_auth_unavailable'
    | 'authorization_failed'
    | 'token_exchange_failed'
    | 'token_validation_failed'
    | 'session_changed'
    | 'token_persistence_failed';

export class StepUpError extends Error {
    public name: string;
    public readonly code: StepUpErrorCode;
    /** OAuth `error_description` or the native error message, when there was one. */
    public readonly errorDescription: string | null;
    /**
     * For `authorization_failed`: the code `react-native-app-auth` rejected with.
     * On iOS this is a generic code such as `authentication_failed`, not the OAuth error.
     */
    public readonly nativeCode: string | null;
    /** The underlying error, when there was one. */
    public readonly cause?: unknown;

    constructor(
        code: StepUpErrorCode,
        message: string,
        details: {
            errorDescription?: string | null;
            nativeCode?: string | null;
            cause?: unknown;
        } = {}
    ) {
        super(message);
        this.name = 'StepUpError';
        this.code = code;
        this.errorDescription = details.errorDescription ?? null;
        this.nativeCode = details.nativeCode ?? null;
        if (details.cause !== undefined) this.cause = details.cause;
        Object.setPrototypeOf(this, StepUpError.prototype);
    }
}
