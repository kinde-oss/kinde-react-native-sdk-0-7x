import { isLikelyUserCancelled } from '../Utils';

/**
 * Classifies a rejection from react-native-app-auth's `authorize()` using the
 * native error's structure (`code`, `domain`, `userInfo`) rather than its
 * message, which on iOS can be Kinde's own `error_description` or text in the
 * device's language.
 *
 * What reaches JS (react-native-app-auth 8.4.1 to 9.1.0, React Native 0.73 bridge
 * and 0.89 bridgeless):
 * - iOS: `code` is a generic `authentication_failed` (or a standard OAuth code),
 *   `domain` is the NSError domain, and `userInfo` is the NSError's userInfo.
 *   An OAuth error redirect has domain `org.openid.appauth.oauth_authorization`
 *   and the callback's query in `userInfo.OIDOAuthErrorResponseErrorKey`.
 *   A user cancel has domain `org.openid.appauth.general` and an underlying
 *   ASWebAuthenticationSession error with code `"1"` (canceledLogin).
 * - Android: there is no `domain`. An OAuth error redirect has `code` set to
 *   the raw OAuth `error`. A user cancel has code `authentication_error` and
 *   AppAuth's fixed message "User cancelled flow".
 */

const IOS_OAUTH_DOMAINS = [
    'org.openid.appauth.oauth_authorization',
    'org.openid.appauth.oauth_token'
];
const IOS_GENERAL_DOMAIN = 'org.openid.appauth.general';
const IOS_WEB_AUTH_SESSION_DOMAIN =
    'com.apple.AuthenticationServices.WebAuthenticationSession';
/** ASWebAuthenticationSessionErrorCodeCanceledLogin */
const IOS_WEB_AUTH_SESSION_CANCELED = '1';
const ANDROID_USER_CANCELLED_MESSAGE = 'User cancelled flow';

/**
 * Codes react-native-app-auth (or React Native) rejects with itself. On
 * Android, any other code is the authorization server's OAuth `error`.
 */
const APP_AUTH_CODES = [
    'authentication_failed',
    'authentication_error',
    'authentication_in_progress',
    'browser_not_found',
    'configuration_error',
    'service_configuration_fetch_error',
    'run_time_exception',
    'token_exchange_failed',
    'registration_failed',
    'token_refresh_failed',
    'end_session_failed',
    'EUNSPECIFIED'
];

type NativeAuthError = {
    code?: unknown;
    message?: unknown;
    domain?: unknown;
    userInfo?: any;
};

export type OAuthErrorResponse = {
    /** The OAuth `error` code, or `null` when the native layer did not keep it. */
    error: string | null;
    /** The OAuth `error_description`, or the native message. */
    errorDescription: string;
    /** The callback's `state`, when the native layer kept it (iOS only). */
    state: string | null;
    /**
     * Whether the callback's query reached JS (iOS, in
     * `userInfo.OIDOAuthErrorResponseErrorKey`). Only then can `state` be checked.
     */
    hasResponse: boolean;
};

const asString = (value: unknown): string | null =>
    typeof value === 'string' && value !== '' ? value : null;

const messageOf = (error: NativeAuthError): string =>
    typeof error?.message === 'string' ? error.message : String(error);

/**
 * The OAuth error the authorization server redirected back with, or `null`
 * when the rejection did not come from the server (cancel, missing module,
 * browser problem and so on).
 */
export const readOAuthError = (error: unknown): OAuthErrorResponse | null => {
    const native = (error ?? {}) as NativeAuthError;
    const response = native.userInfo?.OIDOAuthErrorResponseErrorKey;
    const responseError = asString(response?.error);
    const domain = asString(native.domain);
    const code = asString(native.code);

    // AppAuth-iOS also uses the OAuth domain for errors it raises itself on a
    // success redirect (state mismatch), with the query but no
    // OIDOAuthErrorResponseErrorKey in userInfo. So the domain alone counts
    // only when the runtime dropped userInfo entirely.
    if (
        responseError !== null ||
        (domain !== null &&
            IOS_OAUTH_DOMAINS.includes(domain) &&
            native.userInfo == null)
    ) {
        return {
            error:
                responseError ??
                (code !== null && !APP_AUTH_CODES.includes(code) ? code : null),
            errorDescription:
                asString(response?.error_description) ?? messageOf(native),
            state: asString(response?.state),
            hasResponse: responseError !== null
        };
    }

    // Android passes the OAuth `error` through as the code.
    if (domain === null && code !== null && !APP_AUTH_CODES.includes(code)) {
        return {
            error: code,
            errorDescription: messageOf(native),
            state: null,
            hasResponse: false
        };
    }

    return null;
};

/**
 * Whether the user dismissed the browser. Decided from the native error's
 * structure. The message is never consulted for an OAuth error (it is Kinde's
 * text). It is used only for Android's fixed AppAuth cancel message, for iOS
 * AppAuth general errors without an underlying error, and for errors with no
 * native structure at all.
 */
export const isUserCancellation = (error: unknown): boolean => {
    if (readOAuthError(error)) return false;

    const native = (error ?? {}) as NativeAuthError;
    const domain = asString(native.domain);
    const code = asString(native.code);

    if (domain !== null) {
        if (domain !== IOS_GENERAL_DOMAIN) return false;
        const underlying = native.userInfo?.NSUnderlyingError;
        if (underlying && typeof underlying === 'object') {
            return (
                underlying.domain === IOS_WEB_AUTH_SESSION_DOMAIN &&
                String(underlying.code) === IOS_WEB_AUTH_SESSION_CANCELED
            );
        }
        // No underlying error (older AppAuth paths): an AppAuth general error,
        // so its message is AppAuth's or the system's, never Kinde's.
        return isLikelyUserCancelled(native);
    }

    if (code !== null) {
        return (
            code === 'authentication_error' &&
            messageOf(native) === ANDROID_USER_CANCELLED_MESSAGE
        );
    }

    // A plain JS error with no native structure.
    return isLikelyUserCancelled(native);
};
