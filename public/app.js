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

  let roomId = null;
  let unsubscribe = null;
  let latest = []; // last snapshot, kept in memory only

  showJoin();

  $("join-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("join-error").textContent = "";
    const code = $("room").value.trim();
    $("room").value = "";
    if (code.length < 4) return;
    try {
      await signInAnonymously(auth);
      roomId = code;
      listen();
      $("join").hidden = true;
      $("chat").hidden = false;
      $("text").focus();
    } catch (err) {
      $("join-error").textContent = "Could not connect. Try again.";
    }
  });

  $("send-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("text").value.trim();
    if (!text || !roomId || !auth.currentUser) return;
    $("text").value = "";
    await addDoc(messagesCol, {
      roomId,
      uid: auth.currentUser.uid,
      text: text.slice(0, 1000),
      createdAt: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    });
  });

  $("delete").addEventListener("click", async () => {
    if (!roomId || !confirm("Delete every message in this room for everyone?")) return;
    // No expireAt filter here: expired but not yet removed messages go too.
    const snap = await getDocs(query(messagesCol, where("roomId", "==", roomId)));
    for (let i = 0; i < snap.docs.length; i += 500) {
      const batch = writeBatch(db);
      snap.docs.slice(i, i + 500).forEach((d) => batch.delete(d.ref));
      await batch.commit();
    }
  });

  $("leave").addEventListener("click", leave);

  // Leave no trace when the app is hidden or closed.
  addEventListener("pagehide", leave);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") leave();
  });

  // Hide messages that expire while the room is open.
  setInterval(render, 30 * 1000);

  function listen() {
    // TTL deletion can lag by ~24h, so filter expired messages in the query.
    const q = query(
      messagesCol,
      where("roomId", "==", roomId),
      where("expireAt", ">", Timestamp.now()),
      orderBy("expireAt"),
    );
    unsubscribe = onSnapshot(q, (snap) => {
      latest = snap.docs.map((d) => d.data());
      render();
    }, () => leave());
  }

  function render() {
    const list = $("messages");
    list.replaceChildren();
    const now = Date.now();
    const me = auth.currentUser && auth.currentUser.uid;
    for (const m of latest) {
      if (!m.expireAt || m.expireAt.toMillis() <= now) continue;
      const li = document.createElement("li");
      li.textContent = m.text; // textContent: never parse message text as HTML
      if (m.uid === me) li.className = "mine";
      list.append(li);
    }
    list.scrollTop = list.scrollHeight;
  }

  function leave() {
    if (unsubscribe) unsubscribe();
    unsubscribe = null;
    roomId = null;
    latest = [];
    $("messages").replaceChildren();
    $("text").value = "";
    $("room").value = "";
    if (auth.currentUser) signOut(auth).catch(() => {});
    showJoin();
  }

  function showJoin() {
    $("chat").hidden = true;
    $("join").hidden = false;
  }
}
