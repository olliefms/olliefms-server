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
  Revoking, replacing, or running out stops every tablet it paired too: whoever revokes a
  code wants its holders out. There is no API for any of it, so
  nobody signed in anywhere can make a code that lasts.
- **DM6. A truck of one's own, five at a time.** Each use makes a truck with a driver, a
  trailer, three places and a trip that nobody else ever gets. The sixth tablet
  takes the place of the one paired longest ago, whose records are then archived. The first
  draft lent five lasting trucks out in turn and put them right in between. A review showed
  that a visitor could leave them in a state that could not be put right (a trailer on
  somebody else's trip, a truck out of service), and that the next one read
  their check calls and hours. With new records there is nothing to put right.
- **DM7. The trip is made with the truck**, having left its pickup an hour ago, so it is there
  when the tablet first asks. Every quarter of an hour, a tablet in use whose trip is over or
  late, and was not changed for half an hour, gets another.
- **DM10. Limits, because strangers hold the code:** a code pairs 60 tablets
  an hour and 200 a day, and one tablet makes 30 changes (300 in other companies) and 120
  reads a minute and stores 1,000 positions an hour. Someone with the code can still push
  others out by pairing five times, or use the hour's tablets up; the answer is another code,
  which starts from nothing. Two uses
  that must not disturb each other, such as Google's and a trade show's, get two companies.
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
visitor gets a truck, a crew and places of their own, with a trip that is under way when they look.
