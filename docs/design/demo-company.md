# Demo companies: decisions

A record of what was chosen on 2026-12-23 and 24, and why. DM1 to DM10 are the demo company made on the host and its
pairing code; DM11 to DM19 are the demos that visitors start themselves. How to use it:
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
  `olliefms tenant create --demo`, on the server's host, makes one, and since DM11 the server
  itself, for a visitor. The API can't, so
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

## Demos that visitors start themselves

Reviewers of the office and driver apps, and people thinking of buying, should be able to look round a
working company with one press: as its owner, a dispatcher or a driver, with trucks on the road, free to
add trucks and pair tablets, and without finding what the last visitor typed.

- **DM11. Everyone gets a company of their own.** The demo company made on the host is only the front door:
  a press on its sign-in page gives the visitor a new company at an address nobody can guess
  (`demo-` and twelve random characters). One shared company, emptied by a timer, was the other way. It would
  show one stranger's words and photos to the next, let any of them break it for all, and wipe a
  reviewer's work in the middle of a check whatever the timer said. The visitor can give the address to a colleague, and the
  front door's cookie leads back to the same company for a week.
- **DM12. No password, and only there.** The sign-in that asks for none works in a company whose row has `demo_ends_at`,
  read from the database at every use, and only for the three accounts made with it, which have no
  password. The column is written once, when the server makes a visitor's demo. A trigger
  refuses to set or change it later, so no setting, command or mistake opens a real company this way.
  The front door itself asks its few real accounts for their passwords.
- **DM13. Three buttons: owner, dispatcher, driver.** Owner and dispatcher lead to the office app and driver to the driver app,
  each through the ordinary sign-in from there on, so the apps are tried as customers have them. The driver is seated
  in truck 101, with a trip to work through.
- **DM14. Nothing leaves a demo.** Every background job that sends something or asks another service says what it does in a
  demo instead, and a test fails for a new one that doesn't. Emails are written, logged and marked sent without
  being sent. No program is looked up or registered, and no webhook address is checked. Pushes, webhooks, factoring and modules' jobs do nothing. Routes come from the server's built-in map, so visitors
  use none of the routing service's allowance and, as that work has a queue of its own, delay no real company's. Places are found from a built-in list of towns.
- **DM15. What a stranger could spoil or misuse is refused** (403 `demo-blocked`): in a visitor's demo, changing accounts,
  programs, the company's name and its settings on the server, device secrets, and the export; in every demo, also
  webhooks, pushes, email servers and modules. A test lists every area where writing is open, so a new one has to be decided. A
  demo holds 60 files and 40 MB, of 6 MB each at most and two uploaded at a time. Each person makes 60 changes and 600 reads a minute,
  and all of its people and tablets together 1,200 changes an hour and 1,500 reads a minute.
- **DM16. The trucks move by themselves**, by the server's clock and its own map of main roads, at 54 to 60 mph with time at the docks. Eleven
  of the twelve trucks are driven, and any truck the visitor dispatches too; the visitor's own driver and trucks with a tablet in use are left to
  them. Nothing is remembered between runs: where a truck is follows from its trip's records. So a demo nobody looks at costs nothing,
  and is brought up to date when somebody comes back. Appointments and the drivers' hours fit the road, except for two trucks that run late while a demo waits for its visitor, so
  that the office has something to act on and the rest looks like a company that runs well. After a run the job rests three times as long as it took, so many demos in
  use slow each other's trucks down, not real companies.
- **DM17. It ends by itself:** a day after it was last used, and after seven days at the latest. Everything goes, the
  company's row included, which happens to no other company. The statement that begins it names the condition itself, a trigger guards the row, and a
  test counts every table of a real company, the front door and the default company before and after.
- **DM18. Three stand ready, made one at a time in the background.** Making one writes a few thousand rows and takes ten seconds or
  more. A review showed that making them while visitors wait let a dozen presses at once hold real companies up for 20 seconds. So a visitor gets one that is ready, and when there is none
  the page asks them to press again in half a minute. One that has waited four hours is replaced, and the visitor's own driver gets a new trip as the demo is given out, so that nobody starts with a day gone stale.
- **DM19. A fair share of the places.** One network may have a fifth of them at a time (never fewer than four), known by a hash of its address that is deleted with
  the demo, and starts 12 an hour. When all are taken, the demo unused for longest makes room once it has been left for 30 minutes, or
  for 10 minutes if it was only looked at (two hours and 20 minutes at first, which let too few visitors in on a small server). The page says so, and tells
  someone who comes back that theirs has ended. A store's reviewers of Cab don't depend on a free place: they have a company of their own (DM1 to DM10). Failing that, the network with more than three gives one up. So a visitor alone, such as a reviewer, is never put out by someone who takes many.

**It costs nothing extra to run.** It is work for a server and database that are there anyway: a run every half
minute, of about 0.2 seconds for each demo in use on our test machine.

**Left out:** a permit book and documents in the demo that the pairing code opens (the screens show that there are
none).

**Better than what is sold today.** The large fleet platforms show a recording or a sales call:
Motive offers [a video to watch](https://gomotive.com/watch-demo/fleet-management/), Samsara
[product demos](https://samsara.com/resources/demos/fleet-solutions) and webinars, and Alvys
[a demo to ask for](https://alvys.com/demo-page). We found none that lets a stranger work in the product itself. Here
anyone does, in one press and with no address or phone number asked: in a company of their own, as three different people, with
trucks that drive, and with a real tablet if they have one.
