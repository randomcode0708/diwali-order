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
// isMember() in firestore.rules. Test accounts use their own "test" room
// (see isTester() in firestore.rules), so testing never touches the real one.
const USERS = [
  // hint: first character of sha256("email:code"), so a code is only tried
  // on its own account (wrong tries lock an account for a while). Update it
  // whenever a code changes: printf 'name@chat.invalid:123456' | sha256sum
  { name: "Saurabh", email: "saurabh@chat.invalid", room: "main", hint: "f" },
  { name: "Anil", email: "anil@chat.invalid", room: "main", hint: "b" },
  { name: "Tester A", email: "testa@chat.invalid", room: "test", hint: "1" },
  { name: "Tester B", email: "testb@chat.invalid", room: "test", hint: "7" },
];
const roomOf = (email) => (USERS.find((u) => u.email === email) || { room: "main" }).room;
// A second PIN opens a made-up chat that never touches Firebase. Only its
// SHA-256 fingerprint is kept here.
const DECOY_PIN_SHA256 = "8d969eef6ecad3c29a3a629280e686cf0c3f5d5a86aff3ca12020c923adc6c92";
const DECOY_ME = "me@decoy.invalid";
const DECOY_OTHER = "it@decoy.invalid";
const nameOf = (email) => email === DECOY_OTHER ? "Saurabh (IT)"
  : (USERS.find((u) => u.email === email) || { name: "?" }).name;

async function sha256(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Firestore-Timestamp look-alike for the made-up chat.
const fakeTime = (ms) => ({ toMillis: () => ms, toDate: () => new Date(ms) });

// The made-up chat, dated 7 days before the moment the PIN is entered.
function decoyMessages() {
  const day = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const I = DECOY_OTHER, ME = DECOY_ME;
  const script = [
    ["10:02", ME, "Hi Saurabh, my laptop has been really slow since yesterday's update. Takes ages to open anything."],
    ["10:05", I, "Hi, which model is it? And can you send me the asset tag on the sticker underneath?"],
    ["10:06", ME, "MacBook Pro 14\" (M3), asset tag LT-4471"],
    ["10:09", I, "Thanks. I can see it. The device is flagged as missing a security patch, so its network access was restricted automatically."],
    ["10:10", ME, "That explains it. I can't connect to my Devpods and Terrablob downloads are really slow too."],
    ["10:12", I, "Yes, Devpod access is blocked until the patch is installed, and Terrablob traffic is throttled. Please restart and keep it plugged in for about 20 minutes so the update can finish."],
    ["10:13", ME, "Ok restarting now"],
    ["10:41", ME, "It installed the macOS update but Devpods still time out"],
    ["10:44", I, "I've raised ticket INC0048213 with the network team to lift the block. It can take a few hours."],
    ["10:45", ME, "Will I lose any files?"],
    ["10:47", I, "No, nothing gets deleted. Just don't use a personal hotspot to get around it in the meantime."],
    ["10:48", ME, "Got it 👍"],
    ["15:20", I, "Network team has cleared your device. Can you check now?"],
    ["15:26", ME, "Working now, Devpods connect again and Terrablob downloads are fast. Thanks!"],
    ["15:27", I, "Great, closing the ticket. Ping me if it happens again."],
  ];
  return script.map(([hm, email, text], i) => {
    const [h, m] = hm.split(":").map(Number);
    const t = new Date(day);
    t.setHours(h, m, 0, 0);
    return { id: "d" + i, email, text, createdAt: fakeTime(t.getTime()), expireAt: fakeTime(8.64e15) };
  });
}

async function start() {
  const [{ initializeApp }, authMod, fs] = await Promise.all([
    import(`${SDK}/firebase-app.js`),
    import(`${SDK}/firebase-auth.js`),
    import(`${SDK}/firebase-firestore.js`),
  ]);
  const { initializeAuth, inMemoryPersistence, signInWithEmailAndPassword, signOut } = authMod;
  const {
    initializeFirestore, memoryLocalCache, collection, doc, query, where, orderBy,
    onSnapshot, addDoc, setDoc, getDoc, getDocs, writeBatch, serverTimestamp, Timestamp,
  } = fs;

  // Firebase Hosting serves this project's web config at this reserved URL.
  const config = await (await fetch("/__/firebase/init.json", { cache: "no-store" })).json();
  const app = initializeApp(config);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  const db = initializeFirestore(app, { localCache: memoryLocalCache() }, "chat");
  const messagesCol = collection(db, "messages");
  const presenceCol = collection(db, "presence");
  const receiptsCol = collection(db, "receipts");
  // GIFs too big for one message are split into parts/{messageId}-{n}.
  const partsCol = collection(db, "parts");

  const typingCol = collection(db, "typing");
  // One shared room for everyone (test accounts have their own).
  const myRoom = () => roomOf(auth.currentUser && auth.currentUser.email);
  const roommates = () => USERS.filter((u) => u.room === myRoom() && u.email !== auth.currentUser.email);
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
  let decoy = false; // showing the made-up chat
  // Pop-ups and pickers the app opens itself take focus away from the page;
  // that must not count as leaving the app.
  let picking = false; // photo picker or clipboard prompt open
  let pickingTimer = null;
  function setPicking(on) {
    picking = on;
    clearTimeout(pickingTimer);
    // Never longer than 2 minutes, in case the picker closes without telling us.
    if (on) pickingTimer = setTimeout(() => { picking = false; }, 2 * 60 * 1000);
  }
  let ownDialogAt = 0;
  const ask = (m) => { ownDialogAt = Date.now(); const r = confirm(m); ownDialogAt = Date.now(); return r; };
  const note = (m) => { ownDialogAt = Date.now(); alert(m); ownDialogAt = Date.now(); };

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
      if (await sha256(code) === DECOY_PIN_SHA256) { enterDecoy(); return; }
      $("login-error").textContent = "Checking…";
      // Only accounts whose hint matches are tried. A locked account
      // doesn't stop the others being tried.
      let ok = false;
      let locked = false;
      for (const u of USERS) {
        if ((await sha256(u.email + ":" + code))[0] !== u.hint) continue;
        try {
          await signInWithEmailAndPassword(auth, u.email, code);
          ok = true;
          break;
        } catch (err) {
          if (err.code === "auth/too-many-requests") locked = true;
        }
      }
      if (!ok && locked) {
        $("login-error").textContent = "Too many tries. Wait a few minutes.";
        return;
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

  // Made-up chat: shown like the real one, kept only on screen, nothing sent.
  function enterDecoy() {
    decoy = true;
    messages = decoyMessages();
    $("login-error").textContent = "";
    $("login").hidden = true;
    $("chat").hidden = false;
    renderMessages();
    renderPeople();
    $("messages").scrollTop = $("messages").scrollHeight;
  }
  const myEmail = () => decoy ? DECOY_ME : auth.currentUser && auth.currentUser.email;

  $("send-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const text = $("text").value.trim();
    if (decoy && (text || pendingImage)) {
      $("text").value = "";
      const m = { id: "d" + Date.now(), email: DECOY_ME, text: text.slice(0, 1000),
        createdAt: fakeTime(Date.now()), expireAt: fakeTime(8.64e15) };
      if (replyTo) m.replyTo = replyTo;
      if (pendingImage && isVideo(pendingImage)) { m.videoParts = 1; bigImages.set(m.id, pendingImage); }
      else if (pendingImage) m.image = pendingImage;
      setReply(null);
      setImage(null);
      messages.push(m);
      renderMessages();
      $("messages").scrollTop = $("messages").scrollHeight;
      return;
    }
    if ((!text && !pendingImage) || !unsubMessages || !auth.currentUser) return;
    $("text").value = "";
    setTyping(false);
    const msg = {
      roomId: myRoom(),
      uid: auth.currentUser.uid,
      email: auth.currentUser.email,
      text: text.slice(0, 1000),
      createdAt: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + RETENTION_MS),
    };
    if (replyTo) msg.replyTo = replyTo;
    const image = pendingImage;
    setReply(null);
    setImage(null);
    const video = !!image && isVideo(image);
    if (!image || (!video && image.length <= MAX_IMAGE_CHARS)) {
      if (image) msg.image = image;
      await addDoc(messagesCol, msg).catch(() => note("Could not send. Try again."));
      return;
    }
    // Video or big GIF: upload the parts first, then the message that points to them.
    const ref = doc(messagesCol);
    const parts = [];
    for (let i = 0; i < image.length; i += PART_CHARS) parts.push(image.slice(i, i + PART_CHARS));
    msg[video ? "videoParts" : "imageParts"] = parts.length;
    const what = video ? "video" : "GIF";
    bigImages.set(ref.id, image); // the sender sees it straight away
    const status = $("send-status");
    try {
      for (let i = 0; i < parts.length; i++) {
        status.hidden = false;
        status.textContent = "Sending " + what + "… " + Math.round((i / parts.length) * 100) + "%";
        await setDoc(doc(partsCol, ref.id + "-" + i), { email: msg.email, roomId: msg.roomId, data: parts[i], expireAt: msg.expireAt });
      }
      await setDoc(ref, msg);
    } catch {
      note("Could not send the " + what + ". Try again.");
    }
    status.hidden = true;
  });

  // ---- Bottom menu ("sheet") used for message actions and attach options.
  function openSheet(preview, items) {
    $("sheet").querySelector(".sheet-preview").replaceChildren(...preview);
    $("sheet").querySelector(".sheet-preview").hidden = !preview.length;
    const list = $("sheet").querySelector(".sheet-items");
    list.replaceChildren();
    for (const it of items) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sheet-item" + (it.danger ? " danger-text" : "");
      b.textContent = it.label;
      b.addEventListener("click", () => { if (fresh()) return; closeSheet(); it.run(); });
      list.append(b);
    }
    sheetOpenedAt = performance.now();
    $("sheet").hidden = false;
  }
  // iPhone Safari can deliver the tap that opened the menu a second time,
  // onto the menu itself; ignore taps in the first moment after opening.
  let sheetOpenedAt = 0;
  const fresh = () => performance.now() - sheetOpenedAt < 350;
  function closeSheet() { $("sheet").hidden = true; }
  $("sheet").querySelector(".sheet-backdrop").addEventListener("click", () => { if (!fresh()) closeSheet(); });
  $("sheet").querySelector(".sheet-cancel").addEventListener("click", () => { if (!fresh()) closeSheet(); });

  // Actions for one message: Reply, Copy, View image, Select, Delete.
  function messageMenu(id) {
    const m = messages.find((x) => x.id === id);
    if (!m) return;
    const items = [{ label: "Reply", run: () => setReply(quoteOf(m)) }];
    if (m.text) {
      items.push({ label: "Copy text", run: () => navigator.clipboard.writeText(m.text).catch(() => {}) });
    }
    if (imageOf(m)) items.push({ label: "View image", run: () => view(imageOf(m)) });
    if (m.videoParts && bigImages.has(m.id)) items.push({ label: "View video", run: () => viewVideo(m.id) });
    items.push({ label: "Select", run: () => { setSelecting(true); toggleSelected(id, true); } });
    items.push({ label: "Delete for everyone", danger: true, run: () => deleteIds([id]) });
    const preview = quoteParts(quoteOf(m));
    openSheet([wrap("quote", preview)], items);
  }

  function quoteOf(m) {
    const label = m.videoParts ? "Video" : m.imageParts ? "GIF"
      : safeImage(m.image) ? (m.image.startsWith("data:image/gif") ? "GIF" : "Photo") : "";
    const text = m.text || label;
    return { id: m.id, email: m.email || m.code || "", text: (label && m.text ? label + ": " : "") .concat(text).slice(0, 100) };
  }

  function wrap(cls, nodes) {
    const d = document.createElement("div");
    d.className = cls;
    d.append(...nodes);
    return d;
  }

  // ---- Touch and mouse on messages. A short tap opens the menu (or, while
  // selecting, ticks the message); holding opens the menu too. Pointer
  // events are used instead of click, which iPhone Safari fires unreliably
  // on plain elements.
  let press = null;
  let holdTimer = null;
  $("messages").addEventListener("pointerdown", (e) => {
    const li = e.target.closest("li[data-id]");
    if (!li || e.button > 0) { press = null; return; }
    press = { li, x: e.clientX, y: e.clientY, held: false };
    clearTimeout(holdTimer);
    holdTimer = setTimeout(() => {
      if (!press || selecting) return;
      press.held = true;
      if (navigator.vibrate) navigator.vibrate(15);
      messageMenu(press.li.dataset.id);
    }, 450);
  });
  $("messages").addEventListener("pointermove", (e) => {
    if (press && Math.hypot(e.clientX - press.x, e.clientY - press.y) > 10) {
      clearTimeout(holdTimer);
      press = null; // it is a scroll, not a tap
    }
  });
  $("messages").addEventListener("pointercancel", () => { clearTimeout(holdTimer); press = null; });
  $("messages").addEventListener("pointerup", (e) => {
    clearTimeout(holdTimer);
    const p = press;
    press = null;
    if (!p || p.held) return;
    if (selecting) { toggleSelected(p.li.dataset.id); return; }
    if (e.target.closest("a")) return; // links open as normal
    const vid = e.target.closest(".media.video");
    if (vid) { togglePlay(vid); return; }
    const quote = e.target.closest(".quote");
    if (quote) { jumpTo(quote.dataset.id); return; }
    messageMenu(p.li.dataset.id);
  });
  $("messages").addEventListener("click", (e) => {
    // While selecting, or right after a hold, a link must not open.
    if (e.target.closest("a") && selecting) e.preventDefault();
  });
  $("messages").addEventListener("contextmenu", (e) => {
    const li = e.target.closest("li[data-id]");
    if (!li) return;
    e.preventDefault(); // our menu instead of the browser's
    if (!selecting && !(press && press.held)) messageMenu(li.dataset.id);
  });

  // ---- Selecting several messages: bar at the bottom instead of the box.
  $("select-cancel").addEventListener("click", () => setSelecting(false));
  $("select-delete").addEventListener("click", () => deleteIds([...selected]));

  async function deleteIds(ids) {
    if (!ids.length) return;
    const n = ids.length === 1 ? "this message" : "these " + ids.length + " messages";
    if (!ask("Delete " + n + " for everyone?")) return;
    setSelecting(false);
    if (decoy) { messages = messages.filter((m) => !ids.includes(m.id)); renderMessages(); return; }
    const refs = [];
    for (const id of ids) {
      refs.push(doc(messagesCol, id));
      const m = messages.find((x) => x.id === id);
      for (let n = 0; m && n < (m.imageParts || m.videoParts || 0); n++) refs.push(doc(partsCol, id + "-" + n));
    }
    await deleteRefs(refs).catch(() => note("Could not delete. Try again."));
  }

  async function deleteRefs(refs) {
    for (let i = 0; i < refs.length; i += 400) {
      const batch = writeBatch(db);
      refs.slice(i, i + 400).forEach((r) => batch.delete(r));
      await batch.commit();
    }
  }

  function setSelecting(on) {
    selecting = on;
    selected.clear();
    if (on) { setReply(null); setImage(null); }
    $("chat").classList.toggle("selecting", on);
    $("select-bar").hidden = !on;
    $("send-form").hidden = on;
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

  // ---- Photos, GIFs and videos, as data: URLs. Up to ~700 KB of image goes
  // inside the message (Firestore's limit is 1 MiB a document). Videos and
  // bigger GIFs, up to 10 MB, are split into parts and only downloaded when
  // shown on screen. Media is only ever shown, never offered for saving: no
  // download or save options, no long-press menu, no dragging out.
  const MAX_IMAGE_CHARS = 950000; // about 700 KB of image
  const MAX_GIF_BYTES = 10 * 1000 * 1000;
  const MAX_VIDEO_BYTES = 10 * 1000 * 1000;
  const isVideo = (url) => typeof url === "string" && url.startsWith("data:video/");
  const videoEls = new Map(); // messageId -> player, kept so playback survives re-renders
  const blobUrls = new Map(); // messageId -> blob: URL of a video
  const PART_CHARS = 900000;
  const MAX_BIG_CHARS = 16 * PART_CHARS;
  let pendingImage = null;
  const bigImages = new Map(); // messageId -> data: URL, memory only
  const loadingBig = new Set();
  const bigObserver = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) loadBig(e.target.dataset.big, Number(e.target.dataset.parts));
  }, { root: $("messages"), rootMargin: "200px" });

  async function loadBig(id, n) {
    if (bigImages.has(id) || loadingBig.has(id) || !(n > 0 && n <= 16)) return;
    loadingBig.add(id);
    try {
      const snaps = await Promise.all([...Array(n).keys()].map((i) => getDoc(doc(partsCol, id + "-" + i))));
      const url = snaps.map((d) => (d.exists() ? d.data().data : "")).join("");
      if (!safeImage(url) && !safeVideo(url)) throw new Error("bad");
      if (!messages.some((m) => m.id === id)) return; // signed out or deleted meanwhile
      bigImages.set(id, url);
      for (const ph of $("messages").querySelectorAll(".msg-img.loading")) {
        if (ph.dataset.big === id) ph.replaceWith(isVideo(url) ? videoEl(id, url) : imgEl(url));
      }
    } catch {
      for (const ph of $("messages").querySelectorAll(".msg-img.loading")) {
        if (ph.dataset.big === id) ph.textContent = ph.dataset.kind + " unavailable";
      }
    } finally {
      loadingBig.delete(id);
    }
  }

  // An image inside a wrapper with a transparent cover on top, so a long
  // press or right-click lands on the cover and never offers "Save image".
  function imgEl(url) {
    const w = document.createElement("span");
    w.className = "media";
    const img = document.createElement("img");
    img.className = "msg-img";
    img.alt = "";
    img.draggable = false;
    img.src = url;
    w.append(img);
    return w;
  }

  // Video player without the browser's controls (they include download,
  // full screen with share/save, picture-in-picture and casting). Tap plays
  // and pauses.
  function videoEl(id, url) {
    if (videoEls.has(id)) return videoEls.get(id);
    if (!blobUrls.has(id)) blobUrls.set(id, URL.createObjectURL(dataUrlToBlob(url)));
    const w = document.createElement("span");
    w.className = "media video";
    w.dataset.id = id;
    const v = makeVideo(blobUrls.get(id) + "#t=0.1"); // #t: show a first frame
    const play = document.createElement("span");
    play.className = "play";
    v.addEventListener("play", () => w.classList.add("playing"));
    v.addEventListener("pause", () => w.classList.remove("playing"));
    v.addEventListener("ended", () => w.classList.remove("playing"));
    w.append(v, play);
    videoEls.set(id, w);
    return w;
  }

  function makeVideo(src) {
    const v = document.createElement("video");
    v.className = "msg-img";
    v.playsInline = true;
    v.setAttribute("playsinline", "");
    v.setAttribute("webkit-playsinline", "");
    v.preload = "metadata";
    v.disablePictureInPicture = true;
    v.disableRemotePlayback = true;
    v.setAttribute("x-webkit-airplay", "deny");
    v.setAttribute("controlslist", "nodownload nofullscreen noremoteplayback noplaybackrate");
    v.draggable = false;
    v.src = src;
    return v;
  }

  function togglePlay(w) {
    const v = w.querySelector("video");
    if (v.paused) {
      for (const other of videoEls.values()) if (other !== w) other.querySelector("video").pause();
      v.play().catch(() => {});
    } else v.pause();
  }

  function dataUrlToBlob(url) {
    const [head, b64] = url.split(",");
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Blob([bytes], { type: head.slice(5, head.indexOf(";")) });
  }

  // A message's image: inline, or a big GIF already downloaded.
  const imageOf = (m) => (m.videoParts ? null : safeImage(m.image) ? m.image : bigImages.get(m.id) || null);

  // No "Save image", copying or dragging out of media anywhere in the app.
  for (const ev of ["contextmenu", "dragstart", "copy"]) {
    document.addEventListener(ev, (e) => {
      if (e.target.closest && e.target.closest(".media, #viewer, #attach-bar")) e.preventDefault();
    });
  }

  $("attach").addEventListener("click", () => {
    openSheet([], [
      { label: "Photo, video or GIF from library", run: () => { setPicking(true); $("file").click(); } },
      { label: "Paste image", run: pasteFromClipboard },
    ]);
  });
  $("file").addEventListener("cancel", () => setPicking(false));
  $("file").addEventListener("change", () => {
    setPicking(false);
    const f = $("file").files[0];
    $("file").value = "";
    if (f) useImageFile(f);
  });
  $("attach-cancel").addEventListener("click", () => setImage(null));
  // Pasting an image (e.g. a GIF a keyboard copied) into the message box.
  $("text").addEventListener("paste", (e) => {
    const f = [...(e.clipboardData ? e.clipboardData.files : [])].find((x) => x.type.startsWith("image/"));
    if (f) { e.preventDefault(); useImageFile(f); }
  });
  // Drag and drop on a computer.
  $("chat").addEventListener("dragover", (e) => e.preventDefault());
  $("chat").addEventListener("drop", (e) => {
    const f = [...e.dataTransfer.files].find((x) => x.type.startsWith("image/") || x.type.startsWith("video/"));
    if (f) { e.preventDefault(); useImageFile(f); }
  });

  async function pasteFromClipboard() {
    try {
      setPicking(true); // iPhone may show a "Paste" prompt
      const items = await navigator.clipboard.read().finally(() => setTimeout(() => setPicking(false), 1000));
      for (const item of items) {
        const type = item.types.find((t) => t.startsWith("image/"));
        if (type) { useImageFile(await item.getType(type)); return; }
      }
      note("There is no image on the clipboard. Copy a photo or GIF first.");
    } catch {
      note("Could not read the clipboard. Long-press the message box and choose Paste instead.");
    }
  }

  async function useImageFile(file) {
    try {
      let url;
      if (file.type.startsWith("video/")) {
        if (file.size > MAX_VIDEO_BYTES) {
          note("This video is too big (" + (file.size / 1e6).toFixed(1) + " MB). The limit is 10 MB, about 30-60 seconds.");
          return;
        }
        url = await readAsDataURL(file);
        if (!safeVideo(url)) { note("This kind of video can't be sent."); return; }
        setImage(url);
        return;
      }
      if (file.type === "image/gif") {
        if (file.size > MAX_GIF_BYTES) {
          note("This GIF is too big (" + (file.size / 1e6).toFixed(1) + " MB). The limit is 10 MB.");
          return;
        }
        url = await readAsDataURL(file); // shrinking would lose the animation
      } else {
        url = await readAsDataURL(file);
        if (url.length > MAX_IMAGE_CHARS || !safeImage(url)) url = await shrink(file);
      }
      if (!safeImage(url)) { note("This kind of image can't be sent."); return; }
      setImage(url);
    } catch {
      note("Could not open that file.");
    }
  }

  function readAsDataURL(blob) {
    return new Promise((ok, fail) => {
      const r = new FileReader();
      r.onload = () => ok(r.result);
      r.onerror = fail;
      r.readAsDataURL(blob);
    });
  }

  // Re-encode a photo as JPEG, smaller each try, until it fits.
  async function shrink(file) {
    const img = await createImageBitmap(file);
    for (const [side, q] of [[1600, 0.82], [1280, 0.75], [1024, 0.7], [800, 0.65], [640, 0.6]]) {
      const k = Math.min(1, side / Math.max(img.width, img.height));
      const c = document.createElement("canvas");
      c.width = Math.round(img.width * k);
      c.height = Math.round(img.height * k);
      c.getContext("2d").drawImage(img, 0, 0, c.width, c.height);
      const url = c.toDataURL("image/jpeg", q);
      if (url.length <= MAX_IMAGE_CHARS) return url;
    }
    throw new Error("too big");
  }

  function setImage(url) {
    pendingImage = url;
    $("attach-bar").hidden = !url;
    const video = isVideo(url);
    $("attach-preview").hidden = video;
    $("attach-bar").querySelector(".note").textContent = video
      ? "Video (" + (url.length * 0.75 / 1e6).toFixed(1) + " MB). Add a caption or tap send"
      : "Add a caption or tap send";
    if (url && !video) $("attach-preview").src = url;
    else $("attach-preview").removeAttribute("src");
    if (url) $("text").focus();
  }

  function safeVideo(url) {
    return typeof url === "string" && url.length <= MAX_BIG_CHARS
      && /^data:video\/(mp4|quicktime|webm|x-m4v);base64,[A-Za-z0-9+/=]+$/.test(url);
  }

  // Only plain raster images in a data: URL are ever shown (never SVG or links).
  function safeImage(url) {
    return typeof url === "string" && url.length <= MAX_BIG_CHARS
      && /^data:image\/(gif|png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url);
  }

  function view(url) {
    const img = document.createElement("img");
    img.alt = "";
    img.draggable = false;
    img.src = url;
    $("viewer").replaceChildren(img);
    $("viewer").hidden = false;
  }
  // Bigger view of a video, still without the browser's controls.
  function viewVideo(id) {
    for (const w of videoEls.values()) w.querySelector("video").pause();
    const v = makeVideo(blobUrls.get(id));
    $("viewer").replaceChildren(v);
    $("viewer").hidden = false;
    v.play().catch(() => {});
  }
  function closeViewer() {
    $("viewer").hidden = true;
    $("viewer").replaceChildren();
  }
  $("viewer").addEventListener("click", closeViewer);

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
    const me = myEmail();
    n.textContent = r.email === me ? "You"
      : r.email && r.email.includes("@") ? nameOf(r.email) : (r.email || "?");
    const t = document.createElement("span");
    t.textContent = r.text.length > 80 ? r.text.slice(0, 80) + "…" : r.text;
    return [n, t];
  }

  function jumpTo(id) {
    const li = [...$("messages").querySelectorAll("li[data-id]")].find((x) => x.dataset.id === id);
    if (!li) { note("The original message is no longer here."); return; }
    li.scrollIntoView({ behavior: "smooth", block: "center" });
    li.classList.add("flash");
    setTimeout(() => li.classList.remove("flash"), 1500);
  }

  $("delete").addEventListener("click", async () => {
    if (decoy) {
      if (ask("Delete every message for everyone?")) { messages = []; renderMessages(); }
      return;
    }
    if (!unsubMessages || !ask("Delete every message for everyone?")) return;
    // No expireAt filter here: expired but not yet removed messages go too.
    const snap = await getDocs(query(messagesCol, where("roomId", "==", myRoom())));
    // Big GIFs' parts, orphans included.
    const parts = await getDocs(query(partsCol, where("roomId", "==", myRoom())));
    await deleteRefs([...snap.docs, ...parts.docs].map((d) => d.ref))
      .catch(() => note("Could not delete everything. Try again."));
  });

  // Leave no trace when the app is hidden or closed: clear and sign out.
  // Phones take a picture of the screen for the app switcher as soon as the
  // app loses focus, which can be before it is "hidden", and a quick swipe to
  // the switcher and back may never hide it. So losing focus also signs out,
  // except for the app's own pop-ups and the photo picker.
  addEventListener("blur", (e) => {
    if (e.target !== window) return;
    if (picking || Date.now() - ownDialogAt < 1500) return;
    leave();
  });
  addEventListener("focus", () => { if (picking) setTimeout(() => setPicking(false), 1000); });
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
      where("roomId", "==", myRoom()),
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
    // "… is typing": one small record per person, refreshed while they type.
    unsubTyping = roommates().map((u) => onSnapshot(doc(typingCol, u.email), (snap) => {
      const d = snap.data();
      // Local receive time, so a wrong phone clock doesn't matter. Ignore a
      // record left over from an app that closed while typing.
      const fresh = d && d.typing && d.at && Math.abs(Date.now() - d.at.toMillis()) < 60 * 1000;
      typingSeen[u.email] = fresh ? Date.now() : 0;
      renderTyping();
    }, () => {}));
    beat(true);
  }

  const TYPING_SHOW_MS = 6000; // hide "typing" this long after the last update
  let unsubTyping = [];
  let typingSeen = {}; // email -> local time their "typing" last arrived
  let typingSentAt = 0; // when we last said we are typing (0 = not typing)
  let typingStop = null;

  $("text").addEventListener("input", () => {
    if (decoy || !unsubMessages || !auth.currentUser) return;
    clearTimeout(typingStop);
    if (!$("text").value.trim()) { setTyping(false); return; }
    if (Date.now() - typingSentAt > 3000) setTyping(true);
    typingStop = setTimeout(() => setTyping(false), 4000);
  });

  function setTyping(on) {
    if (!auth.currentUser || (!on && !typingSentAt)) return Promise.resolve();
    if (!on) clearTimeout(typingStop);
    typingSentAt = on ? Date.now() : 0;
    return setDoc(doc(typingCol, auth.currentUser.email), { typing: on, at: serverTimestamp() }).catch(() => {});
  }

  function renderTyping() {
    const now = Date.now();
    const names = decoy || !auth.currentUser ? []
      : roommates().filter((u) => now - (typingSeen[u.email] || 0) < TYPING_SHOW_MS).map((u) => u.name);
    const el = $("typing");
    el.hidden = !names.length;
    if (!names.length) return;
    el.replaceChildren(names.join(" and ") + (names.length > 1 ? " are typing" : " is typing"));
    const dots = document.createElement("span");
    dots.className = "dots";
    dots.innerHTML = "<i></i><i></i><i></i>"; // fixed markup only
    el.append(dots);
  }
  setInterval(renderTyping, 1000);

  function renderMessages() {
    const list = $("messages");
    // Only jump to the newest message if you were already at the bottom.
    const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
    const keep = list.scrollTop;
    bigObserver.disconnect();
    list.replaceChildren();
    const me = myEmail();
    if (!me) return;
    const now = Date.now();
    let prev = null;
    let lastDay = "";
    for (const m of messages) {
      if (!m.expireAt || m.expireAt.toMillis() <= now) continue;
      const sender = m.email || m.code || "?"; // old messages have a code
      const name = m.email ? nameOf(m.email) : (m.code || "?");
      const mine = m.email === me;
      const time = m.createdAt ? m.createdAt.toDate() : new Date();
      // Like most chat apps, group messages from the same person sent close together.
      // Date line ("Today", "Yesterday", "Sun, 13 Dec") when the day changes.
      const day = time.toDateString();
      const newDay = day !== lastDay;
      if (newDay) {
        lastDay = day;
        const d = document.createElement("li");
        d.className = "day";
        d.textContent = dayLabel(time);
        list.append(d);
      }
      const first = newDay || !prev || prev.sender !== sender || time - prev.time > 5 * 60 * 1000;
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
      if (m.videoParts && bigImages.has(m.id)) bubble.append(videoEl(m.id, bigImages.get(m.id)));
      else if (imageOf(m)) bubble.append(imgEl(imageOf(m)));
      else if (m.imageParts || m.videoParts) {
        const ph = document.createElement("div");
        ph.className = "msg-img loading";
        ph.dataset.big = m.id;
        ph.dataset.parts = m.imageParts || m.videoParts;
        ph.dataset.kind = m.videoParts ? "Video" : "GIF";
        ph.textContent = ph.dataset.kind + " · loading…";
        bubble.append(ph);
        bigObserver.observe(ph);
      }
      bubble.append(...linkify(m.text || ""));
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

  function dayLabel(d) {
    const today = new Date();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    if (d.toDateString() === today.toDateString()) return "Today";
    if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
    const opts = { weekday: "short", day: "numeric", month: "short" };
    if (d.getFullYear() !== today.getFullYear()) opts.year = "numeric";
    return d.toLocaleDateString([], opts);
  }

  // Sending (clock), sent (one tick), delivered (two ticks), read (two
  // coloured ticks). With several people, delivered/read means all of them.
  function tick(m) {
    const t = document.createElement("span");
    t.className = "tick";
    let state = "sending";
    if (decoy) state = "read";
    else if (!m.pending && m.createdAt) {
      const ts = m.createdAt.toMillis();
      const others = USERS.filter((u) => u.email !== m.email && u.room === roomOf(m.email));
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
    const me = myEmail();
    if (!me) return;
    const meOnline = decoy ? navigator.onLine : connected && navigator.onLine;
    $("me").replaceChildren(
      label("You", meOnline ? "Available" : "Offline"),
      avatar("You", meOnline),
    );

    const now = Date.now();
    const list = $("people");
    list.replaceChildren();
    if (decoy) {
      const li = document.createElement("li");
      li.append(avatar("Saurabh (IT)", false), label("Saurabh (IT)", "Offline · last seen 5 days ago"));
      list.append(li);
      return;
    }
    for (const u of USERS) {
      if (u.email === me || u.room !== roomOf(me)) continue;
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
    decoy = false;
    messages = [];
    typingSeen = {};
    clearTimeout(typingStop);
    $("typing").hidden = true;
    bigImages.clear();
    for (const w of videoEls.values()) w.querySelector("video").pause();
    videoEls.clear();
    for (const u of blobUrls.values()) URL.revokeObjectURL(u);
    blobUrls.clear();
    bigObserver.disconnect();
    $("send-status").hidden = true;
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
    setImage(null);
    setSelecting(false);
    closeSheet();
    closeViewer();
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
        unsubTyping.forEach((u) => u());
        unsubTyping = [];
        await setTyping(false);
        await beat(false);
      }
      if (auth.currentUser) await signOut(auth).catch(() => {});
    });
  }
}
