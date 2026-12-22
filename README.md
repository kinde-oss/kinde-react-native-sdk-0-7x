# Kinde React Native SDK 0.7x

The Kinde SDK for React Native SDK 0.7x.

You can also use the React Native 0.7x starter kit [here](https://github.com/kinde-starter-kits/kinde-react-native-starter-kit-0-7x).

[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg?style=flat-square)](https://makeapullrequest.com) [![Kinde Docs](https://img.shields.io/badge/Kinde-Docs-eee?style=flat-square)](https://kinde.com/docs/developer-tools) [![Kinde Community](https://img.shields.io/badge/Kinde-Community-eee?style=flat-square)](https://thekindecommunity.slack.com)

## Requirements

The minimums depend on the `react-native-app-auth` major version your app installs:

|              | With `react-native-app-auth` 8.3+ | With `react-native-app-auth` 9.x |
| ------------ | --------------------------------- | -------------------------------- |
| React Native | 0.73+                             | 0.86+                            |
| iOS          | 12.0+                             | 15.1+                            |
| Android      | API 23+                           | API 24+                          |

> [!NOTE]
>
> - **`react-native-app-auth`:** 8.3.0 or later. Earlier 8.x releases send `state` and `nonce` twice on iOS (they read them from the additional parameters without removing them).
> - **React Native:** this SDK needs 0.73+. `react-native-app-auth` 9.x needs [0.86+](https://github.com/FormidableLabs/react-native-app-auth/releases); use 8.3 or later in the 8.x line for older React Native apps.
> - **iOS:** with 8.x, 12.0+ is required by [AppAuth-iOS 2.0.0](https://github.com/openid/AppAuth-iOS/releases/tag/2.0.0). 9.x sets a 15.1 deployment target, and a fresh `pod install` resolves AppAuth-iOS 3.0.0. If your app targets an earlier iOS version, update your deployment target.
> - **Android:** API 23+ is required by `react-native-keychain`, which has a minimum SDK version of [23](https://github.com/oblador/react-native-keychain/blob/v10.0.0/android/gradle.properties#L14). `react-native-app-auth` 9.x raises this to API 24.

## Development

### Example app

To run the included example app (CocoaPods/Bundler/Ruby setup and run steps), see: [example/README.md](example/README.md)

### Initial set up

1. Clone the repository to your machine:

    ```bash
    git clone https://github.com/kinde-oss/kinde-react-native-sdk-0-7x
    ```

2. Go into the project:

    ```bash
    cd kinde-react-native-sdk-0-7x
    ```

3. Install the dependencies:

    ```bash
    npm install
    ```

### How to build

Implement your modifications and then execute the below command to compile the SDK:

```bash
npm run build
```

### How to add the SDK into an already existing project

1. Go to the project's root directory, then execute the below command:
    ```bash
    npm pack <path-to-sdk-folder>
    // e.g
    npm pack ~/Documents/Projects/kinde-react-native-sdk-0-7x
    ```
2. Update the `package.json` file

```json
{
  ...
  "dependencies": {
    "@kinde-oss/react-native-sdk-0-7x": "file:kinde-oss-react-native-sdk-0-7x-<version>.tgz",
    ...
  }
  ...
}
```

### How to test

To test the SDK, you just need to run the command:

```bash
npm run test;
```

## Documentation

For details on integrating this SDK into your project, head over to the [Kinde docs](https://kinde.com/docs/) and see the [React Native SDK 0.7x](https://kinde.com/docs/developer-tools/react-native-sdk/) doc 👍🏼.

### Step-up authentication

Step-up asks a signed-in user for a stronger (`acr`: `mfa`, or `phr` for phishing-resistant) or more recent (`maxAge`, in seconds) authentication before a sensitive action, without ending their session ([RFC 9470](https://www.rfc-editor.org/rfc/rfc9470)).

```ts
import {
    StepUpError,
    UnmetAuthenticationRequirementsError
} from '@kinde-oss/react-native-sdk-0-7x';

const requirement = { acr: 'mfa', maxAge: 300 } as const;

// 1. Check. If it already holds, skip straight to the API call.
if (!(await client.hasAuthenticationContext(requirement))) {
    try {
        // 2. Step up. Resolves with the new tokens, or null if the user cancelled.
        const tokens = await client.stepUp(requirement);
        if (!tokens) return; // cancelled: the session is unchanged
    } catch (error) {
        if (error instanceof UnmetAuthenticationRequirementsError) {
            // Kinde could not collect the factor (for example, none is enrolled).
            // This is final: do not retry or send the user to login.
        } else if (error instanceof StepUpError) {
            // See error.code, e.g. 'step_up_not_supported' or 'token_exchange_failed'.
        }
        return;
    }
}

// 3. Call the API.
await fetch('https://api.example.com/transfer', {
    method: 'POST',
    headers: { Authorization: `Bearer ${await client.getValidAccessToken()}` }
});
```

- **`null` or an error.** `stepUp` resolves `null` when the browser sheet is closed without an answer from Kinde. That includes the user cancelling, and also the user closing the sheet after Kinde showed its own error page (Kinde does this when a step-up that has started fails for a reason other than an unmet requirement) or after the network dropped. It rejects when Kinde redirects back with an error, and when anything in the SDK fails (see `StepUpError.code`). Unless it succeeds, the SDK does not keep the new tokens and the existing session stays in place. If saving fails it rejects with `token_persistence_failed`; the previous session is put back unless that write fails too.
- `UnmetAuthenticationRequirementsError` is a final answer: the user cannot meet the requirement (for example, no enrolled factor or no passkey). Retrying the same request gets the same error. (A plan without step-up normally shows up earlier, as `StepUpError` `step_up_not_supported`; it arrives as `UnmetAuthenticationRequirementsError` only while discovery is stale after a downgrade.) On Android, native AppAuth does not check `state` on error redirects, so the error cannot be tied to this request: don't permanently disable a feature because of a single one. On iOS the SDK checks the error's `state` itself, and treats an error redirect with a different or missing `state` as `StepUpError` `authorization_failed`. Other OAuth errors from Kinde reject with a `StepUpError` whose `oauthError` holds Kinde's code.
- `phr` meets an `mfa` requirement. `maxAge: 0` asks the user to authenticate again now. `acr` is typed `'mfa' | 'phr'`; at runtime both calls also accept it in any case (for untyped input), so the same requirement object is accepted by `stepUp()` and `hasAuthenticationContext()`.
- **Clocks.** Both calls compare `auth_time` with this device's clock and allow 30 seconds of skew: `auth_time` may be up to 30 seconds older than `maxAge` allows, and any amount in the future. For `maxAge: 0`, `stepUp()` accepts an authentication since the step-up started, while `hasAuthenticationContext()` accepts one within 30 seconds of now. A device clock more than 30 seconds ahead of Kinde's makes `maxAge` step-ups fail with `token_validation_failed`.
- `stepUp` defaults `orgCode` to the organization in the current access token, and `audience` to the one the SDK was configured with. Multiple audiences are sent space-separated.
- With an ephemeral browser session (`iosPrefersEphemeralSession`), the browser has no Kinde session to build on, so the user has to sign in fully, not just provide the missing factor.
- `stepUp` needs the `react-native-app-auth` native module. Unlike `login`, it has no system-browser fallback. It ignores `iosCustomBrowser`: a separate browser app gives no callback when the user abandons it, so the step-up could never finish.
- One browser authorization at a time: while a step-up is open, `login()` and `register()` (including an invitation deep link) resolve `null` without starting or clearing the session, and `stepUp()` rejects with `step_up_in_progress` while a sign-in is open.
- **Errors on iOS and Android.** Both platforms reject with the same error classes. On Android, Kinde's error code arrives as the native error's `code`. On iOS, `react-native-app-auth` keeps the standard OAuth codes (`access_denied`, `invalid_request`, `server_error`, …) but reports a generic code (`authentication_failed`) for non-standard ones such as `unmet_authentication_requirements`, so the SDK reads Kinde's code from the native error's `userInfo`. If a React Native runtime ever drops that `userInfo`, the error arrives as a `StepUpError` with code `authorization_failed`, the native code in `nativeCode` and Kinde's description in `errorDescription`; `oauthError` then holds a standard code, or `null` for a non-standard one.

#### Plans and discovery

`isStepUpSupported()` reads `/.well-known/openid-configuration` and is `true` when it lists `acr_values_supported`. Kinde's [step-up documentation](https://docs.kinde.com/developer-tools/about/using-kinde-without-an-sdk/#step-up-authentication) describes three states:

| Discovery                                                                          | Meaning                            | What this SDK does                                                                            |
| ---------------------------------------------------------------------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `acr_values_supported` listed                                                      | Step-up is available               | Sends `acr_values` and `max_age`                                                              |
| `acr_values_supported` not listed; `acr`, `amr`, `auth_time` in `claims_supported` | Your plan does not include step-up | Rejects `acr` (`step_up_not_supported`); for `maxAge`, see the known limitation below         |
| Neither listed                                                                     | Kinde has turned step-up off       | Rejects `acr`; a `maxAge`-only step-up sends `prompt=login` instead, and `authTime` is `null` |

- `mfa` and `phr` need the [Kinde Scale or Enterprise plan](https://kinde.com/pricing/). On other plans discovery leaves out `acr_values_supported`, so `stepUp({ acr })` rejects with `step_up_not_supported` before opening the browser. Only while discovery is stale after a downgrade does the request reach Kinde, which answers with `unmet_authentication_requirements`.
- Kinde's discovery document can lag a plan change by up to an hour, and the SDK (through `@kinde/js-utils`) caches the answer in memory for an hour, or 30 seconds after a failed request. After a plan change, restart the app to read discovery again.
- **Known limitation:** like `@kinde/js-utils` 0.33.0, this SDK treats "plan does not include step-up" the same as "step-up turned off". On those plans a `maxAge` step-up therefore asks for a full sign-in (`prompt=login`) instead of sending `max_age`, and `getAuthenticationContext()` reports `authTime: null`, so `hasAuthenticationContext({ maxAge })` is always `false`, even though Kinde honours `max_age` there.

> **These checks run on the device and are for UI only.** `hasAuthenticationContext()` and `getAuthenticationContext()` read the stored tokens without verifying them. Your backend must check `acr` and `auth_time` on the verified access token for every sensitive request (Kinde puts `auth_time` on the access token when it can establish it, and always on the ID token), and answer with an RFC 9470 `insufficient_user_authentication` challenge when they don't meet the requirement. In the app, `stepUpRequiredFromResponse(response)` turns such a `401` into a `StepUpRequiredError` carrying the `acr` and `maxAge` to pass to `stepUp()`, or returns `null` for any other response.

## Publishing

The core team handles publishing.

## Contributing

Please refer to Kinde’s [contributing guidelines](https://github.com/kinde-oss/.github/blob/489e2ca9c3307c2b2e098a885e22f2239116394a/CONTRIBUTING.md).

## License

By contributing to Kinde, you agree that your contributions will be licensed under its MIT License.
