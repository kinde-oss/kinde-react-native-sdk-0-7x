import { AdditionalParameters, TokenResponse } from '../../types/KindeSDK';
import KindeSDK from '../KindeSDK';
import Storage from '../Storage';
import {
    additionalParametersToLoginMethodParams,
    generateChallenge,
    generateRandomString,
    isAdditionalParameters,
    isLikelyUserCancelled
} from '../Utils';
import { isUserCancellation, readOAuthError } from './authorizeErrors';
import {
    AuthBrowserOptions,
    IOSCustomBrowser,
    AndroidCustomBrowser,
    warnDeprecatedAuthBrowserOptions
} from '../../types/Auth';
import {
    AcrValue,
    generateAuthUrl,
    IssuerRouteTypes,
    LoginMethodParams,
    LoginRequiredError,
    PromptTypes,
    sanitizeUrl,
    Scopes,
    UnmetAuthenticationRequirementsError
} from '@kinde/js-utils';
import { authorize } from 'react-native-app-auth';
import { Linking, NativeModules } from 'react-native';
import { StepUpError } from '../../common/exceptions/step-up.exception';

/** Timeout for waiting for redirect URL in fallback auth flow (2 minutes) */
const REDIRECT_TIMEOUT_MS = 2 * 60 * 1000;

const isAndroidCustomBrowser = (
    value: string
): value is AndroidCustomBrowser => {
    return (
        value === 'chrome' ||
        value === 'firefox' ||
        value === 'chromeCustomTab' ||
        value === 'firefoxCustomTab' ||
        value === 'samsung' ||
        value === 'samsungCustomTab'
    );
};

const isIOSCustomBrowser = (value: string): value is IOSCustomBrowser => {
    return (
        value === 'safari' ||
        value === 'chrome' ||
        value === 'opera' ||
        value === 'firefox'
    );
};

const toAdditionalParameters = (
    additionalParameters: LoginMethodParams | AdditionalParameters,
    prompt: PromptTypes
): Record<string, string> => {
    const out: Record<string, string> = {
        prompt: String(prompt)
    };

    // Consumer passed Kinde-style (snake_case) params
    if (isAdditionalParameters(additionalParameters)) {
        const params = additionalParameters as AdditionalParameters;
        // Avoid Object.entries for older TS lib targets.
        for (const key in params) {
            if (!Object.prototype.hasOwnProperty.call(params, key)) continue;
            const value = (params as Record<string, unknown>)[key];
            if (value === undefined || value === null) continue;
            // The step-up parameters keep their meaning when mixed with
            // snake_case keys (e.g. a constructor-level org_code plus
            // login({ acrValues, maxAge })); copied as-is, Kinde would ignore them.
            if (key === 'acrValues') {
                out.acr_values = Array.isArray(value)
                    ? value.join(' ')
                    : String(value);
                continue;
            }
            if (key === 'maxAge') {
                out.max_age = String(value);
                continue;
            }
            out[key] = Array.isArray(value)
                ? (value as unknown[]).join(',')
                : String(value);
        }
        return out;
    }

    // Consumer passed LoginMethodParams (camelCase) params
    const params = additionalParameters as LoginMethodParams;
    if (params.audience !== undefined) {
        out.audience = Array.isArray(params.audience)
            ? params.audience.join(',')
            : String(params.audience);
    }
    if (params.connectionId !== undefined)
        out.connection_id = String(params.connectionId);
    if (params.isCreateOrg !== undefined)
        out.is_create_org = String(params.isCreateOrg);
    if (params.lang !== undefined) out.lang = String(params.lang);
    if (params.loginHint !== undefined)
        out.login_hint = String(params.loginHint);
    if (params.orgCode !== undefined) out.org_code = String(params.orgCode);
    if (params.orgName !== undefined) out.org_name = String(params.orgName);
    if (params.planInterest !== undefined)
        out.plan_interest = String(params.planInterest);
    if (params.pricingTableKey !== undefined)
        out.pricing_table_key = String(params.pricingTableKey);
    if (params.invitationCode !== undefined)
        out.invitation_code = String(params.invitationCode);
    if (params.acrValues !== undefined)
        out.acr_values = Array.isArray(params.acrValues)
            ? params.acrValues.join(' ')
            : String(params.acrValues);
    // `0` is a meaningful value ("authenticate again now"), so only skip undefined.
    if (params.maxAge !== undefined) out.max_age = String(params.maxAge);

    return out;
};

type ResolvedBrowserOptions = {
    iosPrefersEphemeralSession: boolean;
    iosCustomBrowser: IOSCustomBrowser | undefined;
    androidAllowCustomBrowsers: AndroidCustomBrowser[] | undefined;
};

/**
 * Maps the SDK's browser options to the ones `react-native-app-auth` accepts,
 * warning once about deprecated options.
 */
const resolveBrowserOptions = (
    options?: AuthBrowserOptions
): ResolvedBrowserOptions => {
    // Warn about deprecated options (once per session)
    warnDeprecatedAuthBrowserOptions(options);

    const iosPrefersEphemeralSession =
        options?.iosPrefersEphemeralSession ?? options?.ephemeralWebSession;

    const iosCustomBrowser: IOSCustomBrowser | undefined =
        options?.iosCustomBrowser &&
        isIOSCustomBrowser(options.iosCustomBrowser)
            ? options.iosCustomBrowser
            : undefined;

    const androidAllowCustomBrowsers: AndroidCustomBrowser[] | undefined =
        options?.androidAllowCustomBrowsers?.filter(isAndroidCustomBrowser);

    return {
        iosPrefersEphemeralSession:
            iosPrefersEphemeralSession === undefined
                ? false
                : Boolean(iosPrefersEphemeralSession),
        iosCustomBrowser,
        androidAllowCustomBrowsers:
            androidAllowCustomBrowsers && androidAllowCustomBrowsers.length
                ? androidAllowCustomBrowsers
                : undefined
    };
};

/** What a step-up authorization request asks for. */
export type StepUpAuthorizationRequest = {
    acr?: AcrValue;
    maxAge?: number;
    orgCode?: string;
    loginHint?: string;
    lang?: string;
    audience?: string | string[];
};

/** A step-up authorization code, with what is needed to exchange and check it. */
export type StepUpAuthorization = {
    authorizationCode: string;
    codeVerifier: string;
    /** The `nonce` sent; the new ID token must carry it. */
    nonce: string;
    /** The `acr_values` sent, or `null` when none was sent. */
    acr: AcrValue | null;
    /** The `max_age` sent, or `null` when none was sent. */
    maxAge: number | null;
    /** The `org_code` sent, or `null` when none was sent. */
    orgCode: string | null;
    /** When the request started, in seconds since the epoch. */
    startedAt: number;
};

/**
 * Waits for a redirect URL to be received via Linking.
 * Returns both a promise and a cancel function to allow cleanup on errors.
 */
const waitForRedirectUrl = (
    redirectUri: string,
    timeoutMs: number
): { promise: Promise<string | null>; cancel: () => void } => {
    let cleanup = () => {
        // assigned below
    };

    const promise = new Promise<string | null>((resolve) => {
        const timeout = setTimeout(() => {
            cleanup();
            resolve(null);
        }, timeoutMs);

        const handler = (event: any) => {
            const url = event?.url ? String(event.url) : '';
            if (!url) return;
            if (!url.startsWith(redirectUri)) return;
            cleanup();
            resolve(url);
        };

        const subscription = (Linking as any).addEventListener
            ? (Linking as any).addEventListener('url', handler)
            : null;

        cleanup = () => {
            clearTimeout(timeout);
            if (subscription?.remove) subscription.remove();
            // Back-compat for older RN versions
            if ((Linking as any).removeEventListener) {
                try {
                    (Linking as any).removeEventListener('url', handler);
                } catch (e) {
                    // Suppress errors from deprecated API; log for debugging
                    if (__DEV__) {
                        console.debug(
                            'removeEventListener cleanup error (expected on newer RN):',
                            e
                        );
                    }
                }
            }
        };
    });

    return { promise, cancel: cleanup };
};

class AuthorizationCode {
    /**
     * It opens the login page in the browser.
     * @param {KindeSDK} kindSDK - The KindeSDK instance
     * @param {boolean} [usePKCE=false] - boolean = false
     * @param {'login' | 'registration' | 'none'} startPage - The start page type
     * @param {AdditionalParameters} additionalParameters - AdditionalParameters = {}
     * @returns A promise that resolves when the URL is opened.
     */
    async authenticate(
        kindeSDK: KindeSDK,
        startPage: 'login' | 'registration' | 'none',
        additionalParameters: LoginMethodParams | AdditionalParameters,
        options?: AuthBrowserOptions
    ): Promise<TokenResponse | null> {
        const browserOptions = resolveBrowserOptions(options);

        let prompt: PromptTypes;
        switch (startPage) {
            case 'login':
                prompt = PromptTypes.login;
                break;
            case 'registration':
                prompt = PromptTypes.create;
                break;
            case 'none':
                prompt = PromptTypes.none;
                break;
        }

        const scopes = kindeSDK.scope.split(' ') as Scopes[];

        // Clear any stale PKCE verifier from a previous auth attempt before starting a new flow.
        // This ensures we don't accidentally use an old verifier if something goes wrong.
        Storage.setCodeVerifier('');

        // Only a rejection from authorize() is classified as a cancel or an
        // OAuth error; failures after it (token exchange, storage) keep their
        // previous handling.
        let authorizeSettled = false;
        try {
            const result = await authorize({
                clientId: kindeSDK.clientId,
                redirectUrl: kindeSDK.redirectUri,
                scopes,
                serviceConfiguration: {
                    authorizationEndpoint: kindeSDK.authorizationEndpoint,
                    tokenEndpoint: kindeSDK.tokenEndpoint
                },
                additionalParameters: toAdditionalParameters(
                    additionalParameters,
                    prompt
                ),
                usePKCE: true,
                skipCodeExchange: true,
                ...browserOptions
            });
            authorizeSettled = true;

            if (!result.authorizationCode) {
                throw new Error(
                    'Authorization did not return an authorizationCode (expected skipCodeExchange=true).'
                );
            }

            // react-native-app-auth gives us the PKCE verifier used; we need it for our manual token exchange.
            if (result.codeVerifier) {
                Storage.setCodeVerifier(result.codeVerifier);
            }

            return await kindeSDK.getToken(
                `${kindeSDK.redirectUri}?code=${encodeURIComponent(
                    result.authorizationCode
                )}`
            );
        } catch (error: any) {
            // Keep parity with previous behavior: cancel/dismiss should resolve null.
            if (
                authorizeSettled
                    ? isLikelyUserCancelled(error)
                    : isUserCancellation(error)
            ) {
                const message = error?.message ?? String(error);
                console.warn('Authentication cancelled or failed.', message);
                return null;
            }

            // Kinde answered with an OAuth error (for example
            // unmet_authentication_requirements for acrValues). That is a final
            // answer: sending the same request through the system browser would
            // only get the same error.
            const oauthError = authorizeSettled ? null : readOAuthError(error);
            if (oauthError) {
                console.warn(
                    'Authentication failed.',
                    oauthError.error ?? '',
                    oauthError.errorDescription
                );
                return null;
            }

            // Fallback path: This triggers when react-native-app-auth throws a non-cancellation
            // error that did not come from Kinde (e.g., native module not linked,
            // ASWebAuthenticationSession unavailable, etc.).
            // Opens the auth URL in the system browser and waits for the redirect back via Linking.
            // This helps keep apps working even if AppAuth native integration isn't complete.
            try {
                const normalizedParams: LoginMethodParams =
                    isAdditionalParameters(additionalParameters)
                        ? (additionalParametersToLoginMethodParams(
                              additionalParameters as AdditionalParameters
                          ) as LoginMethodParams)
                        : (additionalParameters as LoginMethodParams);

                const { codeChallenge, codeVerifier, state } =
                    generateChallenge();
                const nonce = generateRandomString();
                const params = {
                    ...normalizedParams,
                    prompt,
                    clientId: kindeSDK.clientId,
                    redirectURL: kindeSDK.redirectUri,
                    scope: scopes,
                    codeChallenge,
                    nonce,
                    state,
                    codeChallengeMethod: 'S256'
                };

                // Map startPage to the correct IssuerRouteTypes:
                // - 'login' and 'none' -> login route
                // - 'registration' -> register route
                const issuerRoute =
                    startPage === 'registration'
                        ? IssuerRouteTypes.register
                        : IssuerRouteTypes.login;

                const authUrl = await generateAuthUrl(
                    kindeSDK.issuer,
                    issuerRoute,
                    params
                );

                Storage.setState(state);
                Storage.setCodeVerifier(codeVerifier);
                Storage.setNonce(nonce);
                Storage.setCodeChallenge(codeChallenge);

                const canOpen = await Linking.canOpenURL(
                    sanitizeUrl(authUrl.url.toString())
                );
                if (!canOpen) return null;

                const { promise: redirectPromise, cancel: cancelRedirectWait } =
                    waitForRedirectUrl(
                        kindeSDK.redirectUri,
                        REDIRECT_TIMEOUT_MS
                    );

                try {
                    await Linking.openURL(sanitizeUrl(authUrl.url.toString()));
                } catch (openUrlError) {
                    // Clean up the listener immediately if openURL fails
                    cancelRedirectWait();
                    throw openUrlError;
                }

                const redirectedUrl = await redirectPromise;
                if (!redirectedUrl) return null;

                return await kindeSDK.getToken(redirectedUrl);
            } catch (fallbackError: any) {
                // Intentionally return null for all fallback errors to maintain
                // consistent behavior with the primary auth flow. The fallback is
                // a best-effort mechanism; callers should handle null returns.
                const message =
                    fallbackError?.message ??
                    fallbackError ??
                    String(fallbackError);
                console.warn('Authentication fallback failed.', message);
                return null;
            }
        }
    }

    /**
     * Asks Kinde for a stronger or more recent authentication of the signed-in
     * user (RFC 9470), and returns the authorization code without exchanging it.
     *
     * Unlike `authenticate`, this never touches `Storage`, sends no `prompt`
     * (except `prompt=login` when step-up is unsupported and only `maxAge` was
     * asked for, as js-utils does) and has no system-browser fallback: a
     * definitive answer from Kinde must not send the user through Kinde again.
     *
     * Errors are classified from the native error's structure, never from
     * Kinde's description (see `authorizeErrors.ts`; AppAuth's own fixed
     * messages are used only where there is no other signal). On Android the OAuth code is the
     * error's `code`. On iOS `react-native-app-auth` keeps standard OAuth codes
     * but reports a generic code (`authentication_failed`) for non-standard
     * ones such as `unmet_authentication_requirements`, so Kinde's code is read
     * from `userInfo.OIDOAuthErrorResponseErrorKey`. If a runtime ever drops that
     * userInfo, the error becomes a `StepUpError` (`authorization_failed`) that
     * keeps the native code and description; its type is never guessed from
     * the description.
     *
     * @returns The authorization code and what is needed to check the tokens
     * it gives, or `null` if the user cancelled.
     */
    async stepUp(
        kindeSDK: KindeSDK,
        request: StepUpAuthorizationRequest,
        options?: AuthBrowserOptions
    ): Promise<StepUpAuthorization | null> {
        // A custom iOS browser app gives no callback when the user abandons it,
        // so the step-up could never settle. Step-up always uses the system
        // authentication session, which reports a cancel.
        const browserOptions = {
            ...resolveBrowserOptions(options),
            iosCustomBrowser: undefined
        };

        let supported: boolean;
        try {
            supported = await kindeSDK.isStepUpSupported();
        } catch (error: any) {
            throw new StepUpError(
                'discovery_failed',
                `Could not check whether step-up is supported: ${
                    error?.message ?? String(error)
                }`,
                { cause: error }
            );
        }

        if (!supported && request.acr !== undefined) {
            throw new StepUpError(
                'step_up_not_supported',
                'Step-up is not supported on this environment.'
            );
        }

        const nonce = generateRandomString();
        // Our own state, so an iOS error redirect can be tied to this request
        // (AppAuth does not check state on error redirects).
        const state = generateRandomString();
        const additionalParameters: Record<string, string> = {
            supports_reauth: 'true',
            nonce,
            state
        };
        let sentAcr: AcrValue | null = null;
        let sentMaxAge: number | null = null;
        if (supported) {
            if (request.acr !== undefined) {
                additionalParameters.acr_values = request.acr;
                sentAcr = request.acr;
            }
            if (request.maxAge !== undefined) {
                additionalParameters.max_age = String(request.maxAge);
                sentMaxAge = request.maxAge;
            }
        } else {
            // Kinde ignores max_age here, so ask for a full sign-in instead.
            additionalParameters.prompt = PromptTypes.login;
        }
        if (request.orgCode !== undefined)
            additionalParameters.org_code = String(request.orgCode);
        if (request.loginHint !== undefined)
            additionalParameters.login_hint = String(request.loginHint);
        if (request.lang !== undefined)
            additionalParameters.lang = String(request.lang);
        if (request.audience !== undefined)
            additionalParameters.audience = Array.isArray(request.audience)
                ? request.audience.join(' ')
                : String(request.audience);

        // react-native-app-auth reads the same module; without it, authorize() throws.
        if (!NativeModules?.RNAppAuth) {
            throw new StepUpError(
                'app_auth_unavailable',
                'Step-up needs the react-native-app-auth native module, which is not linked. Step-up has no system-browser fallback.'
            );
        }

        const startedAt = Math.floor(Date.now() / 1000);
        let result;
        try {
            result = await authorize({
                clientId: kindeSDK.clientId,
                redirectUrl: kindeSDK.redirectUri,
                scopes: kindeSDK.scope.split(' ') as Scopes[],
                serviceConfiguration: {
                    authorizationEndpoint: kindeSDK.authorizationEndpoint,
                    tokenEndpoint: kindeSDK.tokenEndpoint
                },
                additionalParameters,
                usePKCE: true,
                // Both platforms send the nonce from additionalParameters when this is true.
                useNonce: true,
                skipCodeExchange: true,
                ...browserOptions
            });
        } catch (error: any) {
            const nativeCode =
                typeof error?.code === 'string' ? error.code : null;
            const oauthError = readOAuthError(error);
            const description =
                oauthError?.errorDescription ??
                (typeof error?.message === 'string'
                    ? error.message
                    : String(error));

            // Native AppAuth checks `state` only on success redirects. On iOS the
            // error's state is available and must match ours; Android does not
            // keep it, so there an error redirect cannot be tied to this request.
            // Kinde sends state on step-up error redirects, so on iOS a
            // missing state counts as another request's, like a different one.
            const unrelated =
                oauthError !== null &&
                oauthError.hasResponse &&
                oauthError.state !== state;
            if (oauthError && !unrelated) {
                const details = {
                    errorDescription: description,
                    state: oauthError.state ?? '',
                    acr: request.acr ?? null,
                    maxAge: request.maxAge ?? null
                };
                if (oauthError.error === 'unmet_authentication_requirements') {
                    throw new UnmetAuthenticationRequirementsError(details);
                }
                if (oauthError.error === 'login_required') {
                    throw new LoginRequiredError(details);
                }
            } else if (isUserCancellation(error)) {
                console.warn('Step-up cancelled.', description);
                return null;
            }

            throw new StepUpError(
                'authorization_failed',
                !unrelated
                    ? `Step-up authorization failed: ${description}`
                    : oauthError?.state === null
                      ? `Step-up received an error redirect without a state, so it cannot be tied to this request: ${description}`
                      : `Step-up received an error redirect for a different request: ${description}`,
                {
                    errorDescription: description,
                    nativeCode,
                    oauthError: oauthError?.error ?? null,
                    cause: error
                }
            );
        }

        if (!result?.authorizationCode || !result.codeVerifier) {
            throw new StepUpError(
                'authorization_failed',
                'Step-up authorization did not return an authorization code and PKCE verifier.'
            );
        }

        return {
            authorizationCode: result.authorizationCode,
            codeVerifier: result.codeVerifier,
            nonce,
            acr: sentAcr,
            maxAge: sentMaxAge,
            orgCode: additionalParameters.org_code ?? null,
            startedAt
        };
    }
}

export default AuthorizationCode;
