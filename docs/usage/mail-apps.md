# Mail apps

Read your mail in another app with an **app password**: a separate password for one app.

## What you can use

| Protocol | For | Available |
| --- | --- | --- |
| **IMAP** and **SMTP** | Outlook, Apple Mail, Thunderbird, the Gmail app, phone mail apps | When your administrator turned them on (self-hosted Docker installs only). The app password screen offers them only then. |
| **JMAP** | Apps that support this modern protocol | Always |
| **Calendar and contacts** (CalDAV/CardDAV) | Phone and desktop calendars and address books | When your administrator turned it on; see [Calendar and contacts sync](../caldav-carddav.md) |

## Connect an app

1. Open **Settings → App passwords** and create one.
2. Tick what it can use, and choose the mailboxes.
3. Confirm it is you.
4. Copy the password. **It is shown only once.**
5. In your mail app, add the account as shown below.

### IMAP and SMTP (Outlook, Apple Mail, Thunderbird, Gmail app)

Choose **IMAP** (not POP, not Exchange) and enter the details by hand. Thunderbird and some Android apps may find them by themselves from your email address.

| Field | Incoming (IMAP) | Outgoing (SMTP) |
| --- | --- | --- |
| Server | Your mail server name, the same as your domain's MX host, for example `mail.example.com` (ask your administrator) | The same |
| Port | `993` | `465`, or `587` |
| Security | SSL/TLS | SSL/TLS for 465, STARTTLS for 587 |
| Username | Your full email address | Your full email address |
| Password | The app password | The same app password |

- The app password needs **IMAP** ticked to read mail and **SMTP** ticked to send.
- Mailboxes shared with you appear as folders under `Shared/<address>/`.
- Turn off "Save sent messages on the server" if your app has it. Mailflare already keeps the Sent copy.
- You can send only from your own addresses and from shared mailboxes you may send as. A message needs at least one **To** recipient. Signed or encrypted mail (S/MIME, PGP) cannot be sent this way.

### JMAP

| Field | Value |
| --- | --- |
| Server | `https://<your-mailflare-address>/.well-known/jmap` |
| Username | Any value |
| Password | The app password |

## Remove access

The list under **Your app passwords** shows when and where each was last used. Revoke any you don't recognize.

## Mobile app

You can sign in with your email and password, or scan the sign-in QR code. **Anyone who scans the code can use your mail.**

TODO: Where do users get the mobile app, and which screen shows the QR code?

## Troubleshooting

| Problem | Fix |
| --- | --- |
| Password stopped working | Changing your password or two-step sign-in deletes app passwords. Create a new one. |
| A mailbox is missing | Create a password that includes it |
| "Authentication failed" in a mail app | Use the app password, not your account password, and your full email address as user name. Check the password has IMAP or SMTP ticked. |
| "Too many login attempts" | Wait a minute. Several wrong passwords from one network pause logins from it. |
| Sending is refused ("sender address not allowed") | The From address must be one of your addresses or a shared mailbox you may send as |

## Related

- [Account security](account-security.md)
- [JMAP details](../api.md#jmap)
