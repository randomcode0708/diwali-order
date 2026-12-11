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
    initializeFirestore, memoryLocalCache, collection, query, where, orderBy,
    onSnapshot, addDoc, getDocs, writeBatch, serverTimestamp, Timestamp,
  } = fs;

  // Firebase Hosting serves this project's web config at this reserved URL.
  const config = await (await fetch("/__/firebase/init.json", { cache: "no-store" })).json();
  const app = initializeApp(config);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  const db = initializeFirestore(app, { localCache: memoryLocalCache() }, "chat");
  const messagesCol = collection(db, "messages");

  const ROOM_ID = "main"; // one shared room for everyone
  let unsubscribe = null;
  let latest = []; // last snapshot, kept in memory only
  let queue = Promise.resolve(); // runs join/leave one after another

  // A user's code is the start of their anonymous ID: random, and new
  // every time the app is opened.
  const codeOf = (uid) => uid.slice(0, 6).toUpperCase();

  $("send-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("text").value.trim();
    if (!text || !unsubscribe || !auth.currentUser) return;
    $("text").value = "";
    await addDoc(messagesCol, {
      roomId: ROOM_ID,
      uid: auth.currentUser.uid,
      text: text.slice(0, 1000),
      createdAt: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    });
  });

  $("delete").addEventListener("click", async () => {
    if (!unsubscribe || !confirm("Delete every message for everyone?")) return;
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

  // Hide messages that expire while the app is open.
  setInterval(render, 30 * 1000);

  join();

  function join() {
    queue = queue.then(async () => {
      if (unsubscribe || document.visibilityState === "hidden") return;
      $("status").textContent = "Connecting…";
      $("status").hidden = false;
      $("chat").hidden = true;
      try {
        await signInAnonymously(auth);
      } catch {
        $("status").textContent = "Could not connect. Close and reopen the app.";
        return;
      }
      $("me").textContent = "You: " + codeOf(auth.currentUser.uid);
      // TTL deletion can lag by ~24h, so filter expired messages in the query.
      const q = query(
        messagesCol,
        where("roomId", "==", ROOM_ID),
        where("expireAt", ">", Timestamp.now()),
        orderBy("expireAt"),
      );
      unsubscribe = onSnapshot(q, (snap) => {
        latest = snap.docs.map((d) => d.data());
        render();
      }, () => leave());
      $("status").hidden = true;
      $("chat").hidden = false;
    });
  }

  function render() {
    const list = $("messages");
    list.replaceChildren();
    const now = Date.now();
    const me = auth.currentUser && auth.currentUser.uid;
    for (const m of latest) {
      if (!m.expireAt || m.expireAt.toMillis() <= now) continue;
      const li = document.createElement("li");
      const who = document.createElement("span");
      who.className = "who";
      who.textContent = codeOf(m.uid);
      const body = document.createElement("span");
      body.textContent = m.text; // textContent: never parse message text as HTML
      li.append(who, body);
      if (m.uid === me) li.className = "mine";
      list.append(li);
    }
    list.scrollTop = list.scrollHeight;
  }

  function leave() {
    // Clear the screen right away, then sign out.
    latest = [];
    $("messages").replaceChildren();
    $("text").value = "";
    $("me").textContent = "";
    $("chat").hidden = true;
    queue = queue.then(async () => {
      if (unsubscribe) unsubscribe();
      unsubscribe = null;
      if (auth.currentUser) await signOut(auth).catch(() => {});
    });
  }
}
