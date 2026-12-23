# Demo companies and their pairing code: decisions

A record of what was chosen on 2026-12-23, and why. How to use it:
[../operations/demo-company.md](../operations/demo-company.md).

OllieFMS Cab is to be on Google Play. Google's reviewers must be able to open every
part of an app by themselves, at any time, with details that keep working
([Google's requirements](https://support.google.com/googleplay/android-developer/answer/15748846)).
Cab has no sign-in: a tablet is paired with a code that works once, for 15 minutes,
which somebody in an office has to make. A reviewer has no truck and nobody to ask.

- **DM1. A demo company, not a way round pairing.** The reviewer gets a real server,
  a real code and the app as everyone has it. Nothing in the app knows of
  reviewers, so what is reviewed is what is used.
- **DM2. A company is a demo from the moment it is made, or never.** Only
  `olliefms tenant create --demo`, on the server's host, makes one. The API can't, so
  neither a sign-up service nor a stolen operator token can. A trigger in the
  database refuses to change it, whatever code or person tries, so a real company
  can't be marked by mistake. The `default` tenant can't be one: on a
  server with one company, that is the real one.
- **DM3. The code is for demo companies in three places:** the command, the use of
  the code, and a trigger on the table that holds it.
- **DM4. It lives up to 365 days and works any number of times.** That is what the
  15-minute, one-use code exists to avoid, so it is safe only because of what is
  behind it: made-up records and no customer. It keeps the usual ten characters, so
  the app needs no change. At ten tries a minute from one network, a thousand
  networks guessing for the whole year have about a 1 in 200,000 chance, for a look
  at a demo.
- **DM5. One code at a time, revoked with its tablets.** Making another replaces it.
  Revoking, or replacing, stops every tablet it paired too: whoever revokes a
  code wants its holders out. There is no API for any of it, so
  nobody signed in anywhere can make a code that lasts.
- **DM6. Five trucks, used in turn.** Each use takes the truck whose tablet was
  paired longest ago, and gives that same device a new secret. Two reviewers don't
  disturb each other, the sixth takes the first one's place, and a code
  used ten thousand times leaves five devices, not ten thousand.
- **DM7. The truck's trip is made afresh when a tablet is paired**, and looked at every
  quarter of an hour while a tablet is in use. The old trip is finished, and a new one
  left its pickup an hour ago. A trip somebody touched in the last half hour is left
  alone. The crew, trailer and hours are put right too, and tips
  left by whoever came before are hidden, so nobody reads a stranger's words.
- **DM8. Its records are written by the same code as everyone's**, by an account
  that can't sign in. The places are between San Jose and Sparks, because Android's emulator
  puts itself in Mountain View. The streets don't exist, and the phone numbers are
  from the range kept for fiction.
- **DM9. Nobody is invited to a demo over the API** (409 `demo-tenant`), so no customer
  is put in one by mistake. `GET /v1/instance/tenants` says `demo`, for a billing
  service to leave it out.

**Left out:** a permit book and documents in the demo (the screens show that there are
none), and a demo sign-in for the office and driver apps, which need no code: a
user made on the host is enough.

**Better than what is sold today.** Fleet platforms show their driver apps by a sales
call, or by a shared demo sign-in where everybody sees what the last person left. Here each
visitor gets a truck of their own with a trip that is under way when they look.
