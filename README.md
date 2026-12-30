# Webx Connect (private chat)

A small, real-time chat on Firebase (Hosting, Firestore, email/password Auth).
Everyone shares one room. Only listed people can get in: you type your 6-digit
code and the app works out who you are from it. The top bar shows who you are
and whether each other person is online. Messages are deleted automatically after 24 hours, and
anyone in the room can delete all messages at once with **Delete chat now**.

## Files

```
firebase.json            Hosting site webx-connect (Cache-Control: no-store on every route) + Firestore config
                         (Firestore database ID: chat)
.firebaserc              Firebase project ID (diwali-order; change it if yours differs)
firestore.rules          Security rules
firestore.indexes.json   Index for the room query (roomId + expireAt)
public/index.html        Install screen, login screen, chat screen
public/app.js            All app logic
public/styles.css
public/manifest.json
public/icons/            192px and 512px placeholder icons
```

The app reads its Firebase web config from `/__/firebase/init.json`, which
Firebase Hosting serves for you, so there are no keys to paste in.

## Settings chosen

- Room: one shared room (`roomId` "main").
- Retention: 24 hours (`RETENTION_MS` in `app.js`; the rules allow at most 25 hours).
- Message length: 1000 characters.
- People: Saurabh (`saurabh@chat.invalid`) and Anil (`anil@chat.invalid`).
- Delete: any member may delete any message, so **Delete chat now** clears
  the whole room.

## People and codes

Each person is a Firebase email/password account. The email is a made-up
address ending in `.invalid`, a domain that can never receive mail, so no
password-reset email can go anywhere. The password is the 6-digit code. The
rules only let the emails listed in `firestore.rules` read or write, and
anonymous sign-in is turned off.

**Change someone's code:** Firebase console → Authentication → Users → delete
the user → **Add user** with the same email and the new code. Then update
that person's `hint` in `USERS` in `public/app.js` to the first character of
```bash
printf 'name@chat.invalid:NEWCODE' | sha256sum
```
and deploy hosting. Without the new hint, the new code won't be accepted.

Firebase locks an account for a while after several wrong codes. So the app
tries a code only on accounts whose `hint` matches, which normally means
just the right one: logging in never counts as a wrong code against someone
else. The hint gives away one character of a hash, which narrows a guess
16-fold. Every person's code must be different.

**Add someone:** Authentication → Users → **Add user** (`name@chat.invalid`
and a 6-digit code). Then add them to `USERS` in `public/app.js` and to the
list in `isMember()` in `firestore.rules`, and run:
```bash
firebase deploy --only firestore,hosting
```

Firebase blocks a device for a while after repeated wrong codes, which slows
guessing, but a 6-digit code is still a short password. Change a code if you
think it has leaked.

**Test accounts:** Tester A (`testa@chat.invalid`) and Tester B
(`testb@chat.invalid`) sign in to a separate room, `test`. The rules
(`isTester()`) keep them out of the real room's messages and "typing"
records, and the real room never shows them. The app tries their accounts
only when the code matches their hint, so testing never counts as a wrong
code against a real person.
Delete them in Authentication → Users if you don't want them.

## Remove the old order site first

The old Diwali order site used the Realtime Database with open read/write
rules. Its files have been removed from this repo. To remove it from Firebase:

1. Console → **Realtime Database** → Data → hover the root → **⋮ → Delete**
   (or run `firebase database:remove / --instance diwali-order-default-rtdb`).
2. Realtime Database → **Rules** → set `".read": false, ".write": false` and
   publish, or delete the database from the ⋮ menu if you no longer need it.
3. Project settings → General → **Your apps** → remove any old web app you
   don't want. (Hosting needs one web app registered, so keep or add one.)
4. The old site was served by GitHub Pages from `main`. Turn Pages off in the
   repo's Settings → Pages, or it keeps serving whatever is on `main`.

## Deploy

1. Install the CLI and sign in:
   ```bash
   npm install -g firebase-tools
   ```
   ```bash
   firebase login
   ```
2. In the Firebase console:
   - **Authentication → Sign-in method → Email/Password → Enable**, and
     leave Anonymous off. Add the users as described above.
   - **Firestore Database → Create database** with the database ID `chat`
     (the app and `firebase.json` use `chat`, not `(default)`).
   - **Project settings → Your apps**: make sure there is a Web app.
3. From this folder (only needed once; `firebase.json` and `.firebaserc` are
   already here, so answer "No" to overwriting `firestore.rules`,
   `firestore.indexes.json` and `public/index.html`):
   ```bash
   firebase init hosting firestore
   ```
   You can skip `firebase init` entirely if `.firebaserc` names your project.
4. Deploy rules, index and site:
   ```bash
   firebase deploy --only firestore,hosting
   ```
   The index takes a few minutes to build. Until it is ready the room query fails.
5. Turn on the TTL policy (needs the Google Cloud CLI, signed in with
   `gcloud auth login`):
   ```bash
   gcloud firestore fields ttls update expireAt --collection-group=messages --enable-ttl --database=chat --project=diwali-order
   ```
   Do the same for the parts of big GIFs:
   ```bash
   gcloud firestore fields ttls update expireAt --collection-group=parts --enable-ttl --database=chat --project=diwali-order
   ```
   Optionally do the same for the presence records:
   ```bash
   gcloud firestore fields ttls update expireAt --collection-group=presence --enable-ttl --database=chat --project=diwali-order
   ```
   Check it with:
   ```bash
   gcloud firestore fields ttls list --database=chat --project=diwali-order
   ```
   TTL can take up to about 24 hours after expiry to delete a document, so
   the app also filters `expireAt > now` in every query.
6. Open `https://webx-connect.web.app` on a phone, install it from the browser
   menu, then open it from the home screen.

## Online status

Each signed-in app writes a small `presence/{email}` record every 30 seconds
(`online`, `lastSeen`, `expireAt`). Someone counts as online if their
last update was under 75 seconds ago. When the app is hidden it marks itself
offline; if a phone kills the app first, it shows as offline about a minute
later. Each open app costs about two
Firestore writes a minute.

## Message menu

Tap (or press and hold) a message to open a menu at the bottom of the screen:
**Reply**, **Copy text**, **View image** (for photos and GIFs), **Select**
and **Delete for everyone**.

- **Reply** shows a bar above the message box with who wrote the message and
  the start of it (✕ cancels). The reply stores a small quote of the original
  (`replyTo`: its ID, sender and first 100 characters); tap the quote to jump
  to the original.
- **Select** ticks the message and replaces the message box with a bar
  (✕ · N selected · Delete). Tap more messages to add or remove them. Any
  member can delete any message, like **Delete chat**.

## Photos and GIFs

Tap the picture button next to the message box and choose **Photo or GIF
from library** or **Paste image**, or paste an image straight into the
message box (keyboards that can't insert a GIF into a web page usually copy
it, so it can be pasted). On a computer you can also drag an image in. A
preview appears above the box; add a caption or just send.

Images are stored as `data:` URLs (only GIF, PNG, JPEG or WebP), because
Firebase Storage needs the paid plan. A Firestore document is limited to
1 MiB, so up to about 700 KB goes inside the message (field `image`).
Photos are shrunk automatically to about 300 KB. GIFs can't be shrunk
without losing the animation, so a GIF up to 2 MB is split into documents
of 900,000 characters in `parts/{messageId}-{n}`, and the message stores how
many (`imageParts`). Parts are uploaded first, then the message. Other
people's apps download a big GIF only when it scrolls into view, and keep it
in memory until the app is hidden. Videos can't be sent.

**Why the limits are small:** the `chat` database is Firestore's Enterprise
edition, which counts usage by size. The free plan allows about 20,000 write
units a day (one per KB, about 20 MB of uploads in total) and 50,000 read
units (one per 4 KB). Images are stored as text, which is a third bigger
than the file, so a 2 MB GIF uses about 2,700 write units. When the day's
allowance runs out, nothing can be sent, and online status and ticks stop
updating, until it resets at midnight US Pacific time.

**Blurred until tapped:** photos and GIFs show blurred in the chat with
"Tap to view", and so does the preview before sending. A tap opens the image
clear in the full-screen viewer; tapping the viewer closes it and the image
is blurred again. Holding an image opens the message menu.

**Viewing only:** photos and GIFs sit under a transparent cover, so a long
press or right-click shows the app's own menu, never "Save image", and they
can't be dragged out. The large viewer works the same way. This stops the
easy ways to save, not screenshots or screen recording, and someone
technical can still get the data out of the browser.

Deleting a message deletes its parts, and **Delete chat** deletes every
part. Without TTL, nothing is removed automatically, so delete the chat
regularly.

## Typing

While someone types, the other person sees "Saurabh is typing" with
bouncing dots above the message box. Each person has one `typing/{email}`
record (`typing`, `at`). It's written when they start typing, every 3 seconds
while they keep typing, and when they stop for 4 seconds, send, clear the
box or leave the app. Others hide the line 6 seconds after the last update,
so it disappears even if an app closes without saying so. Only people in the
same room can read it.

## Date lines

Messages are grouped under a date line: "Today", "Yesterday", or the day and
date, such as "Sun, 13 Dec".

## Second PIN

The code screen also accepts a second PIN that opens a made-up, harmless
looking support chat instead of the real room. It never contacts Firebase:
no sign-in, no reads or writes, no online status. It is dated 7 days before
the moment it is opened, you can type, reply and delete in it, and nothing is
kept: it starts over every time. The PIN is stored in `app.js` only as a
SHA-256 hash (`DECOY_PIN_SHA256`). To change it, replace that value with
`echo -n NEWPIN | sha256sum`; it must not match anyone's real code.

This only fools someone looking at the screen. The app's code is public, so a
technical person can see that a second PIN exists, and a 6-digit PIN's hash
can be guessed by trying every number.

## Sent, delivered and read

Your own messages show a clock while sending, one tick once saved on the
server, two grey ticks once the other person's app has received it, and two
indigo ticks once it has been on their screen while the app was in focus.
With more than two people, delivered/read means everyone else.

Each person has one `receipts/{email}` record holding the `createdAt` of the
newest message their app has received (`deliveredUpTo`) and seen
(`readUpTo`). It only moves forward, so it costs a write only when new
messages arrive or are seen. Because the app signs out whenever it is hidden,
it only receives messages while open, so "delivered" and "read" usually
happen together.

## Using it in a browser tab

Open `https://webx-connect.web.app/?browser=1` to skip the install screen.
The app removes `?browser=1` from the address bar straight away, but the
browser may already have saved the full link in its history. A reload
(back to plain `/`) shows the install screen again.

## What this app can and can't do

**It does:**
- Keep auth in memory only (`inMemoryPersistence`) and use Firestore's memory
  cache. App code uses no localStorage, sessionStorage, IndexedDB or cookies,
  and there is no service worker.
- Send `Cache-Control: no-store` on every route.
- Keep one URL (`/`).
- Clear the messages from the screen and sign out whenever the app loses
  focus, is hidden or is closed, including opening the app switcher or
  pulling down the notification shade. You log in again with your code when
  you come back. The app's own pop-ups ("Delete?") and the photo picker don't
  count. Losing focus is the earliest signal a web page gets, so the picture
  the phone keeps for its app switcher should show the code screen, but the
  phone decides when it takes that picture, and a web app can't block it.
- Delete messages from the server after 24 hours (TTL), and hide them as soon
  as they expire.

**It can't:**
- Force private or incognito mode, or erase browser history. The site's URL
  can still show up in history, especially on Android, where installed apps
  run inside Chrome.
- Fully stop the Firebase SDK touching device storage. The SDK keeps a small
  usage "heartbeat" record (dates only, no messages) in IndexedDB, outside
  this app's code.
- Act as a hard lock. The "installed app only" check is a soft gate that a
  technical user can get around (for example with browser dev tools).
- Act as strong security. Anyone who learns or guesses a 6-digit code gets
  in as that person.
- Stop screenshots, screen recording, keyboard learning or predictive text,
  notification previews, or network/DNS logs on the device, network or
  ISP. Google (Firebase) can see message contents on its servers.
- Guarantee that "Delete chat now" removes copies already seen or captured
  by others.
