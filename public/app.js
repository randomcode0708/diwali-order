// Private real-time chat. No localStorage, sessionStorage, IndexedDB, cookies
// or service worker in this file. Firebase is only loaded when the page runs
// as an installed app.

const SDK = "https://www.gstatic.com/firebasejs/10.14.1";
const RETENTION_MS = 24 * 60 * 60 * 1000; // messages expire after 24 hours

const $ = (id) => document.getElementById(id);

// ?browser=1 skips the install gate (read before the URL is cleaned below).
const browserBypass = new URLSearchParams(location.search).get("browser") === "1";

// Keep a single URL: drop any path, query or hash. Never pushState.
if (location.pathname !== "/" || location.search || location.hash) {
  history.replaceState(null, "", "/");
}

const installed =
  matchMedia("(display-mode: standalone)").matches || navigator.standalone === true ||
  browserBypass;

if (!installed) {
  $("install").hidden = false; // Firebase is not loaded or initialised
} else {
  start();
}

async function start() {
  const [{ initializeApp }, authMod, fs] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  const { initializeAuth, inMemoryPersistence, signInAnonymously, signOut } = authMod;
  const {
    initializeFirestore, memoryLocalCache, collection, doc, query, where, orderBy,
    onSnapshot, addDoc, setDoc, getDocs, writeBatch, serverTimestamp, Timestamp,
  } = fs;

  // Firebase Hosting serves this project's web config at this reserved URL.
  const config = await (await fetch("/__/firebase/init.json", { cache: "no-store" })).json();
  const app = initializeApp(config);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  const db = initializeFirestore(app, { localCache: memoryLocalCache() }, "chat");
  const messagesCol = collection(db, "messages");
  const presenceCol = collection(db, "presence");

  const ROOM_ID = "main"; // one shared room for everyone
  const HEARTBEAT_MS = 30 * 1000; // how often we say "still here"
  const ONLINE_MS = 75 * 1000; // no heartbeat for this long = offline
  const SHOW_OFFLINE_MS = 60 * 60 * 1000; // list offline people for 1 hour

  // Random code for this person. Kept in memory only, so it stays the same
  // while the app is open (even when it is hidden and shown again) and is
  // new each time the app is started.
  const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const myCode = Array.from(crypto.getRandomValues(new Uint8Array(6)),
    (n) => ALPHABET[n % ALPHABET.length]).join("");

  let unsubMessages = null;
  let unsubPresence = null;
  let messages = []; // last snapshots, kept in memory only
  let people = [];
  let connected = false;
  let queue = Promise.resolve(); // runs join/leave one after another

  $("send-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("text").value.trim();
    if (!text || !unsubMessages || !auth.currentUser) return;
    $("text").value = "";
    await addDoc(messagesCol, {
      roomId: ROOM_ID,
      uid: auth.currentUser.uid,
      code: myCode,
      text: text.slice(0, 1000),
      createdAt: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    });
  });

  $("delete").addEventListener("click", async () => {
    if (!unsubMessages || !confirm("Delete every message for everyone?")) return;
    // No expireAt filter here: expired but not yet removed messages go too.
    const snap = await getDocs(query(messagesCol, where("roomId", "==", ROOM_ID)));
    for (let i = 0; i < snap.docs.length; i += 500) {
      const batch = writeBatch(db);
      snap.docs.slice(i, i + 500).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  });

  // Leave no trace when the app is hidden or closed; rejoin when shown again.
  addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") leave();
    else join();
  });
  addEventListener("online", renderPeople);
  addEventListener("offline", renderPeople);

  setInterval(() => { if (unsubPresence) beat(true); }, HEARTBEAT_MS);
  // Hide expired messages and update "last seen" while the app is open.
  setInterval(() => { renderMessages(); renderPeople(); }, 15 * 1000);

  join();

  function beat(online) {
    if (!auth.currentUser) return Promise.resolve();
    return setDoc(doc(presenceCol, myCode), {
      uid: auth.currentUser.uid,
      online,
      lastSeen: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    }).catch(() => {});
  }

  function join() {
    queue = queue.then(async () => {
      if (unsubMessages || document.visibilityState === "hidden") return;
      $("status").textContent = "Connecting…";
      $("status").hidden = false;
      $("chat").hidden = true;
      try {
        await signInAnonymously(auth);
      } catch {
        $("status").textContent = "Could not connect. Close and reopen the app.";
        return;
      }
      // TTL deletion can lag by ~24h, so filter expired messages in the query.
      const q = query(
        messagesCol,
        where("roomId", "==", ROOM_ID),
        where("expireAt", ">", Timestamp.now()),
        orderBy("expireAt"),
      );
      unsubMessages = onSnapshot(q, { includeMetadataChanges: true }, (snap) => {
        connected = !snap.metadata.fromCache;
        messages = snap.docs.map((d) => d.data());
        renderMessages();
        renderPeople();
      }, () => leave());
      unsubPresence = onSnapshot(
        query(presenceCol, where("expireAt", ">", Timestamp.now())),
        (snap) => {
          people = snap.docs.map((d) => ({ code: d.id, ...d.data() }));
          renderPeople();
        },
        () => {},
      );
      beat(true);
      $("status").hidden = true;
      $("chat").hidden = false;
    });
  }

  function renderMessages() {
    const list = $("messages");
    list.replaceChildren();
    const now = Date.now();
    for (const m of messages) {
      if (!m.expireAt || m.expireAt.toMillis() <= now) continue;
      const code = m.code || m.uid.slice(0, 6).toUpperCase();
      const li = document.createElement("li");
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = code;
      const body = document.createElement("span");
      body.textContent = m.text; // textContent: never parse message text as HTML
      li.append(who, body);
      if (code === myCode) li.className = "mine";
      list.append(li);
    }
    list.scrollTop = list.scrollHeight;
  }

  function renderPeople() {
    const meOnline = connected && navigator.onLine;
    $("me").replaceChildren(
      dot(meOnline), "You: " + myCode + (meOnline ? " · online" : " · offline"),
    );

    const now = Date.now();
    const others = people
      .filter((p) => p.code !== myCode)
      .map((p) => {
        const seen = p.lastSeen ? p.lastSeen.toMillis() : 0;
        return { code: p.code, seen, online: p.online && now - seen < ONLINE_MS };
      })
      .filter((p) => p.online || now - p.seen < SHOW_OFFLINE_MS)
      .sort((a, b) => (b.online - a.online) || (b.seen - a.seen));

    const list = $("people");
    list.replaceChildren();
    if (!others.length) {
      list.append(item(null, "No one else yet"));
      return;
    }
    for (const p of others) {
      list.append(item(p.online,
        p.code + (p.online ? " · online" : " · offline, seen " + ago(now - p.seen))));
    }
  }

  function item(online, text) {
    const li = document.createElement("li");
    if (online !== null) li.append(dot(online));
    li.append(text);
    return li;
  }

  function dot(online) {
    const d = document.createElement("span");
    d.className = online ? "dot on" : "dot";
    return d;
  }

  function ago(ms) {
    const m = Math.round(ms / 60000);
    if (m < 1) return "just now";
    if (m < 60) return m + " min ago";
    return Math.round(m / 60) + " h ago";
  }

  function leave() {
    // Clear the screen right away, then mark offline and sign out.
    messages = [];
    people = [];
    connected = false;
    $("messages").replaceChildren();
    $("people").replaceChildren();
    $("me").replaceChildren();
    $("text").value = "";
    $("chat").hidden = true;
    queue = queue.then(async () => {
      if (!unsubMessages) return;
      unsubMessages();
      unsubPresence();
      unsubMessages = unsubPresence = null;
      await beat(false);
      await signOut(auth).catch(() => {});
    });
  }
}
