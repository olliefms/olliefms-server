# Notifications in the app: decisions

A record of what was chosen for the notification routes and push (2026-12-22)
and why. The rules themselves are in `docs/STATE_MACHINES.md` (sections 17 and
32); how to run it is in `docs/operations/notifications-and-webhooks.md`.

The main app is getting a bell, a list and push. The server had the parts, but
the newest notifications were on the last page, only push messages had words,
nothing marked everything read, and a phone kept its pushes after its owner
signed it out from elsewhere.

- **NB1. `order=newest|oldest`**, as trips and loads have, with `oldest` still
  the default so no client changes. A cursor names its order when it is
  newest first, and is refused in the other.
- **NB2. The server words every notification.** `title`, `body`, `path` and
  `urgency` come with each one in the list, the stream and webhook bodies, from
  the same function as push. Clients keep no copy of the catalog, and a
  module's types read as well as the core's. Worked out when read, not stored:
  better wording reaches old rows too. They are in US English, as push is; a
  client that translates still has `type` and `payload`.
- **NB3. "Mark all read" names the last one seen.** `{upTo}` covers what the
  person was shown. Without it, one arriving between the screen and the tap
  would be marked read unseen.
- **NB4. Signing out everywhere ends push.** It sits in the one function every
  such sign-out runs, so the person's own, an administrator's, the command
  line's, a new password and a disabled account all do it.
- **NB5. An old access token cannot undo that.** One already issued lasts up to
  15 minutes, and an app that restores a missing subscription by itself would
  put it straight back. The sign-out's time is kept on the principal, and
  registering a subscription needs a token from after it. So does registering
  or changing a webhook, which also goes on delivering after its token expires.
- **NB6. A push is judged again when it is sent.** One read in the app, or
  whose type was turned off, is dropped, on retries too. A type with in-app
  turned off arrives already read by design, and is still pushed.
- **NB7. A driver's trip alerts are high urgency** (2026-12-23): a new trip, and
  a change to one, which covers a cancelled or reassigned trip, as a facility
  warning already was. Google holds
  [normal messages](https://firebase.google.com/docs/cloud-messaging/android-message-priority.md)
  back while a phone dozes. The other types drivers get (an expense reviewed,
  a settlement ready, a licence running out) can wait, and stay normal, so
  high goes on meaning "act now".
- **NB8. What became of each push is logged**, not stored: one line per try with
  the outcome and the push service's status. It answers "was it sent?" with
  no table to keep and prune, and names no push address, since whoever has one
  can push to that browser.

## Compared with other products

From their public help pages on 2026-12-22:

- [Motive](https://helpcenter.gomotive.com/hc/en-us/articles/6175639714333-Notification-Center)
  lists alerts most recent first, with "Mark all as read" and an Important tab.
- [Fleetio](https://help.fleetio.com/en_US/notification-center) lists most
  recent first, with an inbox and an archive kept six months.

Neither page says what happens to an alert that arrives while everything is
being marked read, or to a lost phone's notifications. Here the first stays
unread (NB3), and the second stop with the sign-out (NB4, NB5).
