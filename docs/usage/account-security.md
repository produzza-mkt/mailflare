# Account security

Protect your sign-in. Everything is under **Settings → Security**.

## Add a passkey

A **passkey** signs you in with your fingerprint, face or device PIN.

1. Select **Add a passkey** and confirm it is you.
2. Follow your device's prompt. A name is optional.
3. Choose what happens to your password:

| Choice | Result |
| --- | --- |
| **Use a passkey as your second factor** | Password, then passkey. The passkey also works alone. |
| **Keep my current sign-in** | Passkey is one more way in |
| **Use only passkeys** | Removes password and authenticator codes |

> **Warning:** If your sign-in needs a passkey and you lose them all, only an administrator can help you back in.

## Turn on two-step verification

1. Select **Add authenticator app**.
2. Scan the code with your app and enter the 6-digit code.
3. **Save the recovery codes** somewhere safe.
4. Turn on **Require a second step after password sign-in**.

## Sign in with single sign-on

If your administrator turned on single sign-on, **Settings → Security** shows a **Single sign-on** card.

1. Select **Link …** and confirm it is you (passkey, or password and code). Linking needs a fresh confirmation each time.
2. Sign in at your identity provider. You come back to Security with the account linked.
3. From then on, the sign-in page has a **Continue with …** button above the password form.

Sign-in finds your account by the link to your identity provider, never by email address, so an account that is not linked cannot sign in this way. **Unlink** removes the link and signs out your other devices and apps, and deletes your app passwords and API keys. This session stays signed in.

Your administrator sets it up as described in [single sign-on](../single-sign-on.md). If sign-in through the provider is down, use a passkey; password sign-in may be turned off by your administrator.

## Change your password

Use at least 8 characters. Changing it signs out your mobile devices and deletes your app passwords and API keys.

## Sign out a device

Under **Mobile devices**, select **Sign out** next to the device.

## Recover access

| Situation | Do this |
| --- | --- |
| Forgot password | Use the reset link on the sign-in page. It goes to your recovery email and lasts 30 minutes. |
| Lost authenticator | Use a recovery code |
| Lost every passkey | Ask an admin for a recovery link ([sole admin](../api.md#recover-a-lost-passkey)) |

## Related

- [Mail apps](mail-apps.md)
