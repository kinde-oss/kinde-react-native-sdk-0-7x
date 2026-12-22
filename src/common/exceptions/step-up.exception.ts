/**
 * Why a step-up was rejected, when it was not one of the js-utils errors
 * (`UnmetAuthenticationRequirementsError`, `LoginRequiredError`).
 *
 * - `invalid_options`: `acr` or `maxAge` was missing or not valid.
 * - `no_session`: there is no signed-in user to step up.
 * - `step_up_in_progress`: another step-up, or a sign-in, has not finished yet.
 * - `step_up_not_supported`: `acr` was requested and discovery does not advertise
 *   `acr_values_supported`. (A `maxAge`-only step-up asks for a full sign-in
 *   with `prompt=login` instead.)
 * - `discovery_failed`: `/.well-known/openid-configuration` could not be read.
 * - `app_auth_unavailable`: the `react-native-app-auth` native module is not linked.
 * - `authorization_failed`: the authorization request failed. `oauthError` is
 *   Kinde's OAuth error code when there was one, and `nativeCode` and
 *   `errorDescription` hold what `react-native-app-auth` reported. This
 *   includes an iOS error redirect whose `state` is missing or belongs to
 *   another request.
 * - `token_exchange_failed`: the token endpoint failed, timed out or answered with an error.
 * - `token_validation_failed`: the new tokens did not match the request or the
 *   current user. This includes the user choosing a different account on
 *   Kinde's page during the step-up.
 * - `session_changed`: while the step-up was running, the app's stored session
 *   was cleared (any `clearAll()`: `logout()`/`cleanUp()`, a refresh that failed
 *   with `invalid_grant` or left no usable token, or `KindeProvider` signing
 *   the user out), even if the same user's tokens were written back afterwards,
 *   or it was replaced by another user's session. The new tokens were discarded.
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
     * On iOS, non-standard OAuth errors get a generic code such as
     * `authentication_failed` (standard ones keep their own); use `oauthError`
     * for Kinde's code.
     */
    public readonly nativeCode: string | null;
    /**
     * For `authorization_failed`: the OAuth `error` Kinde redirected back with
     * (for example `access_denied`), or `null` when the failure did not come
     * from Kinde or the native layer did not keep the code.
     */
    public readonly oauthError: string | null;
    /** The underlying error, when there was one. */
    public readonly cause?: unknown;

    constructor(
        code: StepUpErrorCode,
        message: string,
        details: {
            errorDescription?: string | null;
            nativeCode?: string | null;
            oauthError?: string | null;
            cause?: unknown;
        } = {}
    ) {
        super(message);
        this.name = 'StepUpError';
        this.code = code;
        this.errorDescription = details.errorDescription ?? null;
        this.nativeCode = details.nativeCode ?? null;
        this.oauthError = details.oauthError ?? null;
        if (details.cause !== undefined) this.cause = details.cause;
        Object.setPrototypeOf(this, StepUpError.prototype);
    }
}
