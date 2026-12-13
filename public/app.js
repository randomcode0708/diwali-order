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
// their 6-digit code; every code must be different), add them here and to
// isMember() in firestore.rules.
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
  const receiptsCol = collection(db, "receipts");

  const ROOM_ID = "main"; // one shared room for everyone
  const HEARTBEAT_MS = 30 * 1000; // how often we say "still here"
  const ONLINE_MS = 75 * 1000; // no heartbeat for this long = offline

  let unsubMessages = null;
  let unsubPresence = null;
  let unsubReceipts = null;
  let messages = []; // last snapshots, kept in memory only
  let people = [];
  let connected = false;
  // Read receipts. Each person has receipts/{email} holding the createdAt of
  // the newest message their app has received (deliveredUpTo) and the newest
  // one they have seen on screen (readUpTo). Only ever moves forward.
  let selecting = false; // selection mode for deleting chosen messages
  const selected = new Set(); // IDs of selected messages
  let replyTo = null; // message being replied to: { id, email, text }
  let receipts = {}; // email -> { delivered, read } in ms
  let receiptsLoaded = false;
  let myDelivered = 0;
  let myRead = 0;
  let queue = Promise.resolve(); // runs login/leave one after another

  // Login screen: just a code. The code is tried against each person's
  // account in turn (Firebase checks it); the one it opens decides who you are.
  const boxes = [...document.querySelectorAll("#digits input")];
  const clearCode = () => { boxes.forEach((b) => { b.value = ""; }); };
  $("login").hidden = false;
  boxes[0].focus();

  // Six one-digit boxes: typing moves forward, backspace moves back,
  // pasting a whole code fills them all, and the sixth digit submits.
  boxes.forEach((box, i) => {
    box.addEventListener("input", () => {
      const digits = box.value.replace(/\D/g, "");
      if (digits.length > 1) { // paste or autofill of several digits
        digits.slice(0, 6 - i).split("").forEach((d, j) => { boxes[i + j].value = d; });
      } else {
        box.value = digits;
      }
      const next = boxes.find((b) => !b.value);
      if (next) { if (box.value) next.focus(); }
      else $("code-form").requestSubmit();
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Backspace" && !box.value && i > 0) {
        boxes[i - 1].value = "";
        boxes[i - 1].focus();
        e.preventDefault();
      }
    });
    box.addEventListener("focus", () => box.select());
  });

  $("code-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const code = boxes.map((b) => b.value).join("");
    clearCode();
    boxes[0].focus();
    if (!/^\d{6}$/.test(code)) {
      $("login-error").textContent = "Enter your 6-digit code.";
      return;
    }
    queue = queue.then(async () => {
      $("login-error").textContent = "Checking…";
      let ok = false;
      for (const u of USERS) {
        try {
          await signInWithEmailAndPassword(auth, u.email, code);
          ok = true;
          break;
        } catch (err) {
          if (err.code === "auth/too-many-requests") {
            $("login-error").textContent = "Too many tries. Wait a few minutes.";
            return;
          }
        }
      }
      if (!ok) {
        $("login-error").textContent = "Wrong code.";
        return;
      }
      $("login-error").textContent = "";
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
    const msg = {
      roomId: ROOM_ID,
      uid: auth.currentUser.uid,
      email: auth.currentUser.email,
      text: text.slice(0, 1000),
      createdAt: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    };
    if (replyTo) msg.replyTo = replyTo;
    setReply(null);
    await addDoc(messagesCol, msg);
  });

  // Replies: tap a message to quote it; tap a quote to jump to the original.
  // Selection: press and hold a message (or tap Select), then tap messages
  // to choose them, then Delete.
  let holdTimer = null;
  let held = false; // a hold just started selection: ignore the click after it
  $("messages").addEventListener("pointerdown", (e) => {
    const li = e.target.closest("li[data-id]");
    held = false;
    if (!li || e.button > 0) return;
    holdTimer = setTimeout(() => {
      held = true;
      if (!selecting) setSelecting(true);
      toggleSelected(li.dataset.id, true);
      if (navigator.vibrate) navigator.vibrate(20);
    }, 500);
  });
  for (const ev of ["pointerup", "pointercancel", "pointerleave"]) {
    $("messages").addEventListener(ev, () => clearTimeout(holdTimer));
  }
  $("messages").addEventListener("scroll", () => clearTimeout(holdTimer), { passive: true });
  $("messages").addEventListener("contextmenu", (e) => {
    if (e.target.closest("li[data-id]")) e.preventDefault(); // no long-press menu
  });
  $("select").addEventListener("click", () => setSelecting(true));
  $("select-cancel").addEventListener("click", () => setSelecting(false));
  $("select-delete").addEventListener("click", async () => {
    const ids = [...selected];
    if (!ids.length) return;
    const n = ids.length === 1 ? "this message" : "these " + ids.length + " messages";
    if (!confirm("Delete " + n + " for everyone?")) return;
    setSelecting(false);
    for (let i = 0; i < ids.length; i += 500) {
      const batch = writeBatch(db);
      ids.slice(i, i + 500).forEach((id) => batch.delete(doc(messagesCol, id)));
      await batch.commit();
    }
  });

  function setSelecting(on) {
    selecting = on;
    selected.clear();
    if (on) setReply(null);
    $("chat").classList.toggle("selecting", on);
    $("select-bar").hidden = !on;
    $("people").hidden = $("select").hidden = $("delete").hidden = on;
    updateSelection();
  }

  function toggleSelected(id, force) {
    const on = force === undefined ? !selected.has(id) : force;
    if (on) selected.add(id); else selected.delete(id);
    updateSelection();
  }

  function updateSelection() {
    for (const li of $("messages").querySelectorAll("li[data-id]")) {
      li.classList.toggle("selected", selected.has(li.dataset.id));
    }
    $("select-count").textContent = selected.size + " selected";
    $("select-delete").disabled = selected.size === 0;
  }

  $("messages").addEventListener("click", (e) => {
    if (held) { held = false; e.preventDefault(); return; }
    if (selecting) {
      e.preventDefault(); // in selection mode, even links just select
      const li = e.target.closest("li[data-id]");
      if (li) toggleSelected(li.dataset.id);
      return;
    }
    if (e.target.closest("a")) return; // links open as normal
    const quote = e.target.closest(".quote");
    if (quote) { jumpTo(quote.dataset.id); return; }
    const li = e.target.closest("li[data-id]");
    if (!li) return;
    const m = messages.find((x) => x.id === li.dataset.id);
    if (m) setReply({ id: m.id, email: m.email || m.code || "", text: m.text.slice(0, 100) });
  });
  $("reply-cancel").addEventListener("click", () => setReply(null));

  function setReply(r) {
    replyTo = r;
    $("reply-bar").hidden = !r;
    $("reply-bar").querySelector(".quote-body").replaceChildren(...(r ? quoteParts(r) : []));
    if (r) $("text").focus();
  }

  // Sender name and shortened text of a quoted message.
  function quoteParts(r) {
    const n = document.createElement("b");
    const me = auth.currentUser && auth.currentUser.email;
    n.textContent = r.email === me ? "You"
      : r.email && r.email.includes("@") ? nameOf(r.email) : (r.email || "?");
    const t = document.createElement("span");
    t.textContent = r.text.length > 80 ? r.text.slice(0, 80) + "…" : r.text;
    return [n, t];
  }

  function jumpTo(id) {
    const li = [...$("messages").querySelectorAll("li[data-id]")].find((x) => x.dataset.id === id);
    if (!li) { alert("The original message is no longer here."); return; }
    li.scrollIntoView({ behavior: "smooth", block: "center" });
    li.classList.add("flash");
    setTimeout(() => li.classList.remove("flash"), 1500);
  }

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
  $("messages").addEventListener("scroll", markRead, { passive: true });
  addEventListener("focus", markRead);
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
      messages = snap.docs.map((d) => ({ ...d.data(), id: d.id, pending: d.metadata.hasPendingWrites }));
      renderMessages();
      renderPeople();
      // Everything from the server in this snapshot has reached this device.
      if (!snap.metadata.fromCache) markDelivered();
    }, () => leave());
    unsubReceipts = onSnapshot(receiptsCol, (snap) => {
      receipts = {};
      snap.docs.forEach((d) => {
        const r = d.data();
        receipts[d.id] = {
          delivered: r.deliveredUpTo ? r.deliveredUpTo.toMillis() : 0,
          read: r.readUpTo ? r.readUpTo.toMillis() : 0,
        };
      });
      const mine = receipts[auth.currentUser && auth.currentUser.email];
      if (mine) {
        myDelivered = Math.max(myDelivered, mine.delivered);
        myRead = Math.max(myRead, mine.read);
      }
      receiptsLoaded = true;
      renderMessages();
      markDelivered();
    }, () => {});
    unsubPresence = onSnapshot(presenceCol, (snap) => {
      people = snap.docs.map((d) => ({ email: d.id, ...d.data() }));
      renderPeople();
    }, () => {});
    beat(true);
  }

  function renderMessages() {
    const list = $("messages");
    // Only jump to the newest message if you were already at the bottom.
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    const keep = list.scrollTop;
    list.replaceChildren();
    if (!auth.currentUser) return;
    const now = Date.now();
    const me = auth.currentUser.email;
    let prev = null;
    for (const m of messages) {
      if (!m.expireAt || m.expireAt.toMillis() <= now) continue;
      const sender = m.email || m.code || "?"; // old messages have a code
      const name = m.email ? nameOf(m.email) : (m.code || "?");
      const mine = m.email === me;
      const time = m.createdAt ? m.createdAt.toDate() : new Date();
      // Like most chat apps, group messages from the same person sent close together.
      const first = !prev || prev.sender !== sender || time - prev.time > 5 * 60 * 1000;
      prev = { sender, time };

      const li = document.createElement("li");
      li.className = (mine ? "mine" : "other") + (first ? " first" : "");
      li.dataset.id = m.id;
      if (!mine && m.createdAt) li.dataset.ts = m.createdAt.toMillis();
      if (first && !mine) li.append(avatar(name, null));
      const bubble = document.createElement("div");
      bubble.className = "bubble";
      if (first) {
        const meta = document.createElement("span");
        meta.className = "meta";
        const b = document.createElement("b");
        b.textContent = mine ? "You" : name; // your own name is never shown
        meta.append(b);
        meta.append(time.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }));
        bubble.append(meta);
      }
      if (m.replyTo) {
        const q = document.createElement("div");
        q.className = "quote";
        q.dataset.id = m.replyTo.id;
        q.title = "Go to the original message";
        q.append(...quoteParts(m.replyTo));
        bubble.append(q);
      }
      bubble.append(...linkify(m.text));
      if (mine) bubble.append(tick(m));
      li.append(bubble);
      list.append(li);
    }
    list.scrollTop = atBottom ? list.scrollHeight : keep;
    // Forget selected messages that are gone (deleted or expired).
    for (const id of [...selected]) if (!messages.some((m) => m.id === id)) selected.delete(id);
    updateSelection();
    markRead();
  }

  // Sending (clock), sent (one tick), delivered (two ticks), read (two
  // coloured ticks). With several people, delivered/read means all of them.
  function tick(m) {
    const t = document.createElement("span");
    t.className = "tick";
    let state = "sending";
    if (!m.pending && m.createdAt) {
      const ts = m.createdAt.toMillis();
      const others = USERS.filter((u) => u.email !== m.email);
      const r = (u) => receipts[u.email] || { delivered: 0, read: 0 };
      state = "sent";
      if (others.length && others.every((u) => r(u).delivered >= ts)) state = "delivered";
      if (others.length && others.every((u) => r(u).read >= ts)) state = "read";
    }
    t.classList.add(state);
    t.title = { sending: "Sending", sent: "Sent", delivered: "Delivered", read: "Read" }[state];
    const line = 'fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"';
    t.innerHTML = state === "sending" // fixed markup only, no message text
      ? `<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.5" ${line}/><path d="M8 5v3.2l2 1.3" ${line}/></svg>`
      : state === "sent"
        ? `<svg viewBox="0 0 16 16"><path d="M3 8.5l3 3 7-7" ${line}/></svg>`
        : `<svg viewBox="0 0 20 16"><path d="M1.5 8.5l3 3 7-7M8.5 10.5l1 1 7-7" ${line}/></svg>`;
    return t;
  }

  // Newest message from someone else that this device has received.
  function markDelivered() {
    if (!receiptsLoaded || !auth.currentUser) return;
    const me = auth.currentUser.email;
    let newest = 0;
    for (const m of messages) {
      if (m.email !== me && m.createdAt && !m.pending) newest = Math.max(newest, m.createdAt.toMillis());
    }
    if (newest > myDelivered) { myDelivered = newest; saveReceipt(); }
  }

  // Newest message from someone else that is on screen while the app is in
  // focus. Messages scrolled out of view do not count as read.
  function markRead() {
    if (!receiptsLoaded || !auth.currentUser) return;
    if (document.visibilityState !== "visible" || !document.hasFocus()) return;
    const list = $("messages");
    const box = list.getBoundingClientRect();
    let newest = 0;
    for (const li of list.querySelectorAll("li[data-ts]")) {
      const r = li.getBoundingClientRect();
      if (r.bottom > box.top && r.top < box.bottom) newest = Math.max(newest, Number(li.dataset.ts));
    }
    if (newest > myRead) {
      myRead = newest;
      myDelivered = Math.max(myDelivered, newest);
      saveReceipt();
    }
  }

  function saveReceipt() {
    if (!auth.currentUser) return;
    setDoc(doc(receiptsCol, auth.currentUser.email), {
      deliveredUpTo: Timestamp.fromMillis(myDelivered),
      readUpTo: Timestamp.fromMillis(myRead),
    }).catch(() => {});
  }

  // Round avatar with initials; colour picked from the name. online: true,
  // false, or null for no presence badge.
  function avatar(name, online) {
    const colours = ["#5b5fc7", "#c4314b", "#13a10e", "#ca5010", "#0078d4", "#8764b8", "#038387"];
    let h = 0;
    for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    const a = document.createElement("span");
    a.className = "avatar";
    a.style.background = colours[h % colours.length];
    a.textContent = name === "You" ? "You" : name.slice(0, 2).toUpperCase();
    if (online !== null) {
      const b = document.createElement("span");
      b.className = "badge " + (online ? "available" : "offline");
      a.append(b);
    }
    return a;
  }

  // Turn web addresses into links. Text is only ever added as text nodes,
  // never parsed as HTML, and only http(s) links are made.
  function linkify(text) {
    const out = [];
    const re = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
    let last = 0;
    for (const match of text.matchAll(re)) {
      let url = match[0].replace(/[.,;:!?)\]}'"]+$/, ""); // drop trailing punctuation
      const start = match.index;
      if (start > last) out.push(document.createTextNode(text.slice(last, start)));
      const a = document.createElement("a");
      a.href = /^www\./i.test(url) ? "https://" + url : url;
      a.textContent = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      out.push(a);
      last = start + url.length;
    }
    if (last < text.length) out.push(document.createTextNode(text.slice(last)));
    return out;
  }

  function renderPeople() {
    if (!auth.currentUser) return;
    const me = auth.currentUser.email;
    const meOnline = connected && navigator.onLine;
    $("me").replaceChildren(
      label("You", meOnline ? "Available" : "Offline"),
      avatar("You", meOnline),
    );

    const now = Date.now();
    const list = $("people");
    list.replaceChildren();
    for (const u of USERS) {
      if (u.email === me) continue;
      const p = people.find((x) => x.email === u.email);
      const seen = p && p.lastSeen ? p.lastSeen.toMillis() : 0;
      const online = !!(p && p.online && now - seen < ONLINE_MS);
      const li = document.createElement("li");
      li.append(avatar(u.name, online), label(u.name, online ? "Available"
        : "Offline" + (seen ? " · last seen " + ago(now - seen) : "")));
      list.append(li);
    }
  }

  function label(name, status) {
    const w = document.createElement("span");
    w.className = "who";
    const n = document.createElement("span");
    n.className = "name";
    n.textContent = name;
    const st = document.createElement("span");
    st.className = "status";
    st.textContent = status;
    w.append(n, st);
    return w;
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
    receipts = {};
    receiptsLoaded = false;
    myDelivered = myRead = 0;
    $("messages").replaceChildren();
    $("people").replaceChildren();
    $("me").replaceChildren();
    $("text").value = "";
    setReply(null);
    setSelecting(false);
    clearCode();
    $("chat").hidden = true;
    $("login-error").textContent = "";
    $("login").hidden = false;
    queue = queue.then(async () => {
      if (unsubMessages) {
        unsubMessages();
        unsubPresence();
        unsubReceipts();
        unsubMessages = unsubPresence = unsubReceipts = null;
        await beat(false);
      }
      if (auth.currentUser) await signOut(auth).catch(() => {});
    });
  }
}
