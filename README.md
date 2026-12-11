# Private Chat

A small, real-time chat on Firebase (Hosting, Firestore, anonymous Auth).
Everyone shares one room and goes straight in, with no login or code to type.
Each person is shown by a random 6-character code. It is kept in memory only:
it stays the same while the app is open (even when you switch away and back)
and is new each time the app is started. The top bar shows your code and
whether you are online, and everyone else's code with online/offline and
when they were last seen.
Messages are deleted automatically after 24 hours, and anyone can delete all
messages at once with **Delete chat now**.

## Files

```
firebase.json            Hosting (Cache-Control: no-store on every route) + Firestore config
                         (Firestore database ID: chat)
.firebaserc              Firebase project ID (diwali-order; change it if yours differs)
firestore.rules          Security rules
firestore.indexes.json   Index for the room query (roomId + expireAt)
public/index.html        Install screen, chat screen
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
- Delete: anyone signed in may delete any message. Anonymous users get a new
  ID every time they open the app, so "author only" would stop people
  deleting their own older messages.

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
   - **Authentication → Sign-in method → Anonymous → Enable.**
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
   Do the same for the presence records:
   ```bash
   gcloud firestore fields ttls update expireAt --collection-group=presence --enable-ttl --database=chat --project=diwali-order
   ```
   Check it with:
   ```bash
   gcloud firestore fields ttls list --database=chat --project=diwali-order
   ```
   TTL can take up to about 24 hours after expiry to delete a document, so
   the app also filters `expireAt > now` in every query.
6. Open `https://diwali-order.web.app` on a phone, install it from the browser
   menu, then open it from the home screen.

## Online status

Each open app writes a small `presence/{code}` record every 30 seconds
(`uid`, `online`, `lastSeen`, `expireAt`). Someone counts as online if their
last update was under 75 seconds ago. When the app is hidden it marks itself
offline; if a phone kills the app first, it shows as offline about a minute
later. Offline people are listed for an hour. Each open app costs about two
Firestore writes a minute.

## Using it in a browser tab

Open `https://diwali-order.web.app/?browser=1` to skip the install screen.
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
- Clear the messages from the screen and sign out whenever the app is hidden
  or closed. When it is shown again it signs in with a new random code.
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
- Keep strangers out. There is no login: anyone who opens the site (with
  `?browser=1`, or after installing it) can read and post in the room.
- Tell people apart reliably. Codes are random per app start, not names.
  Anyone can see every code, and a technical user could post or set
  presence under someone else's code.
- Stop screenshots, screen recording, keyboard learning or predictive text,
  notification previews, or network/DNS logs on the device, network or
  ISP. Google (Firebase) can see message contents on its servers.
- Guarantee that "Delete chat now" removes copies already seen or captured
  by others.
