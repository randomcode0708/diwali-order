# Private Chat

A small, real-time chat on Firebase (Hosting, Firestore, anonymous Auth).
People join a room by typing a shared room code. Messages are deleted
automatically after 24 hours, and anyone in a room can delete all of its
messages at once with **Delete chat now**.

## Files

```
firebase.json            Hosting (Cache-Control: no-store on every route) + Firestore config
                         (Firestore database ID: chat)
.firebaserc              Firebase project ID (diwali-order; change it if yours differs)
firestore.rules          Security rules
firestore.indexes.json   Index for the room query (roomId + expireAt)
public/index.html        Install screen, join screen, chat screen
public/app.js            All app logic
public/styles.css
public/manifest.json
public/icons/            192px and 512px placeholder icons
```

The app reads its Firebase web config from `/__/firebase/init.json`, which
Firebase Hosting serves for you, so there are no keys to paste in.

## Settings chosen

- Rooms: many rooms, joined by a code (4 to 64 characters).
- Retention: 24 hours (`RETENTION_MS` in `app.js`; the rules allow at most 25 hours).
- Message length: 1000 characters.
- Delete: anyone signed in may delete any message. Anonymous users get a new
  ID every time they join, so "author only" would stop people deleting their
  own older messages.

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
   Check it with:
   ```bash
   gcloud firestore fields ttls list --database=chat --project=diwali-order
   ```
   TTL can take up to about 24 hours after expiry to delete a document, so
   the app also filters `expireAt > now` in every query.
6. Open `https://diwali-order.web.app` on a phone, install it from the browser
   menu, then open it from the home screen.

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
- Keep one URL (`/`). The room code never goes in the address bar.
- Clear the messages from the screen and sign out whenever the app is hidden
  or closed. You type the room code again to come back.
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
- Keep rooms secret from other users of the app. Room codes work like shared
  passwords, but the rules cannot force a query to name a room, so anyone
  with the app and some technical skill can read every room. Use long,
  hard-to-guess codes and don't treat this as end-to-end encrypted.
- Stop screenshots, screen recording, keyboard learning or predictive text,
  notification previews, or network/DNS logs on the device, network or
  ISP. Google (Firebase) can see message contents on its servers.
- Guarantee that "Delete chat now" removes copies already seen or captured
  by others.
