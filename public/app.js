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

// The people allowed in. To add someone, create the account in Firebase
// (Authentication → Users → Add user, email name@chat.invalid, password =
// their 6-digit code), add them here and to MEMBERS in firestore.rules.
const USERS = [
  { name: "Saurabh", email: "saurabh@chat.invalid" },
  { name: "Anil", email: "anil@chat.invalid" },
];
const nameOf = (email) => (USERS.find((u) => u.email === email) || { name: "?" }).name;

async function start() {
  const [{ initializeApp }, authMod, fs] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  const { initializeAuth, inMemoryPersistence, signInWithEmailAndPassword, signOut } = authMod;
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

  let unsubMessages = null;
  let unsubPresence = null;
  let messages = []; // last snapshots, kept in memory only
  let people = [];
  let connected = false;
  let chosen = null; // the user picked on the login screen
  let queue = Promise.resolve(); // runs login/leave one after another

  // Login screen: one button per person, then their code.
  for (const u of USERS) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = u.name;
    b.addEventListener("click", () => pick(u));
    $("names").append(b);
  }
  $("back").addEventListener("click", () => pick(null));
  pick(null);
  $("login").hidden = false;

  function pick(u) {
    chosen = u;
    $("login-error").textContent = "";
    $("code").value = "";
    $("names").hidden = !!u;
    $("code-form").hidden = !u;
    $("login-title").textContent = u ? "Code for " + u.name : "Who are you?";
    if (u) $("code").focus();
  }

  $("code-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = $("code").value.trim();
    $("code").value = "";
    if (!chosen || !/^\d{6}$/.test(code)) {
      $("login-error").textContent = "Enter your 6-digit code.";
      return;
    }
    const user = chosen;
    queue = queue.then(async () => {
      $("login-error").textContent = "Checking…";
      try {
        await signInWithEmailAndPassword(auth, user.email, code);
      } catch (err) {
        $("login-error").textContent = err.code === "auth/too-many-requests"
          ? "Too many tries. Wait a few minutes."
          : "Wrong code.";
        return;
      }
      pick(null);
      $("login").hidden = true;
      listen();
      $("chat").hidden = false;
    });
  });

  $("send-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("text").value.trim();
    if (!text || !unsubMessages || !auth.currentUser) return;
    $("text").value = "";
    await addDoc(messagesCol, {
      roomId: ROOM_ID,
      uid: auth.currentUser.uid,
      email: auth.currentUser.email,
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

  // Leave no trace when the app is hidden or closed: clear and sign out.
  addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") leave();
  });
  addEventListener("online", renderPeople);
  addEventListener("offline", renderPeople);

  setInterval(() => { if (unsubPresence) beat(true); }, HEARTBEAT_MS);
  // Hide expired messages and update "last seen" while the app is open.
  setInterval(() => { renderMessages(); renderPeople(); }, 15 * 1000);

  function beat(online) {
    if (!auth.currentUser) return Promise.resolve();
    return setDoc(doc(presenceCol, auth.currentUser.email), {
      online,
      lastSeen: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    }).catch(() => {});
  }

  function listen() {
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
    unsubPresence = onSnapshot(presenceCol, (snap) => {
      people = snap.docs.map((d) => ({ email: d.id, ...d.data() }));
      renderPeople();
    }, () => {});
    beat(true);
  }

  function renderMessages() {
    const list = $("messages");
    list.replaceChildren();
    if (!auth.currentUser) return;
    const now = Date.now();
    const me = auth.currentUser.email;
    for (const m of messages) {
      if (!m.expireAt || m.expireAt.toMillis() <= now) continue;
      const li = document.createElement("li");
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = m.email ? nameOf(m.email) : (m.code || "?"); // old messages have a code
      const body = document.createElement("span");
      body.textContent = m.text; // textContent: never parse message text as HTML
      li.append(who, body);
      if (m.email === me) li.className = "mine";
      list.append(li);
    }
    list.scrollTop = list.scrollHeight;
  }

  function renderPeople() {
    if (!auth.currentUser) return;
    const me = auth.currentUser.email;
    const meOnline = connected && navigator.onLine;
    $("me").replaceChildren(dot(meOnline),
      "You: " + nameOf(me) + (meOnline ? " · online" : " · offline"));

    const now = Date.now();
    const list = $("people");
    list.replaceChildren();
    for (const u of USERS) {
      if (u.email === me) continue;
      const p = people.find((x) => x.email === u.email);
      const seen = p && p.lastSeen ? p.lastSeen.toMillis() : 0;
      const online = !!(p && p.online && now - seen < ONLINE_MS);
      const li = document.createElement("li");
      li.append(dot(online), u.name + (online ? " · online"
        : " · offline" + (seen ? ", seen " + ago(now - seen) : "")));
      list.append(li);
    }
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
    if (m < 48 * 60) return Math.round(m / 60) + " h ago";
    return Math.round(m / 1440) + " days ago";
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
    $("code").value = "";
    $("chat").hidden = true;
    pick(null);
    $("login").hidden = false;
    queue = queue.then(async () => {
      if (unsubMessages) {
        unsubMessages();
        unsubPresence();
        unsubMessages = unsubPresence = null;
        await beat(false);
      }
      if (auth.currentUser) await signOut(auth).catch(() => {});
    });
  }
}
